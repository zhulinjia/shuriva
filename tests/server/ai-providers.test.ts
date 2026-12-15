import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import type { ServerResponse } from "node:http"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { AI_PROVIDER_PRESETS, initialAiModels } from "../../shared/ai-settings.js"
import { aiProvidersStateSchema } from "../../shared/schemas/ai-settings.js"
import { readAiConfig } from "../../server/ai/config-store.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

type MessageContent = string | { type: string; text?: string }[]
type ModelBody = {
    model: string
    system?: MessageContent
    messages: { role: string; content: MessageContent }[]
    response_format?: { type: string; json_schema?: { strict: boolean; schema: { properties?: object } } }
    output_config?: { format?: { type: string; schema: unknown } }
    tools?: { function: { name: string; parameters: { properties?: object } } }[]
    tool_choice?: { function: { name: string } }
    thinking?: { type: string }
    max_tokens?: number
    max_completion_tokens?: number
}
type ModelCall = { path?: string; bearer?: string; key?: string; version?: string; body: ModelBody }

function textContent(content: MessageContent | undefined): string {
    return typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("")
}

const assistantUrl = "/api/assistant/turns"
function turnPayload(sourceId: string, settings: unknown, overrides: Record<string, unknown> = {}) {
    const state = aiProvidersStateSchema.parse(settings)
    const active = state.providers.find((item) => item.configured && item.serviceId === state.activeServiceId)
    assert.ok(active?.configured)
    const selected = state.providers.find((item) => item.configured && item.serviceId === (overrides.serviceId ?? overrides.provider))
    const profile = selected?.configured ? selected : active
    return assistantInput({ instruction: "Show records", datasourceIds: [sourceId] }, {
        provider: profile.provider,
        serviceId: profile.serviceId,
        serviceRevision: profile.revision,
        modelId: profile.defaultModel,
        ...overrides,
    })
}

function reply(response: ServerResponse, call: ModelCall, output: unknown): void {
    if (output && typeof output === "object" && "kind" in output) {
        if (!call.path?.endsWith("/messages") && call.body.tools?.some(({ function: fn }) => fn.name === "finish_turn")) {
            const native = "tool" in output && "args" in output
                ? chatToolReply(output.args, String(output.tool))
                : chatToolReply({ blocks: "blocks" in output ? output.blocks : [] }, "finish_turn")
            response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(native))
            return
        }
        if (call.path?.endsWith("/messages") && "args" in output) {
            const { args, ...rest } = output
            output = { ...rest, argsJson: JSON.stringify(args) }
        }
    }
    response.writeHead(200, { "content-type": "application/json" })
    response.end(
        JSON.stringify(
            call.path?.endsWith("/messages")
                ? {
                      id: "msg_test",
                      type: "message",
                      role: "assistant",
                      model: call.body.model,
                      content: [{ type: "text", text: JSON.stringify(output) }],
                      stop_reason: "end_turn",
                      stop_sequence: null,
                      usage: { input_tokens: 1, output_tokens: 1 },
                  }
                : call.body.tool_choice
                  ? chatToolReply(output, call.body.tool_choice.function.name)
                  : {
                        id: "chatcmpl_test",
                        object: "chat.completion",
                        created: 1,
                        model: call.body.model,
                        choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(output) }, finish_reason: "stop" }],
                        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
                    },
        ),
    )
}

async function providerFixture(t: TestContext, respond: (call: ModelCall, response: ServerResponse) => void) {
    const calls: ModelCall[] = []
    const server = createServer((request, response) => {
        let body = ""
        request.setEncoding("utf8")
        request.on("data", (chunk: string) => {
            body += chunk
        })
        request.on("end", () => {
            const call: ModelCall = {
                path: request.url,
                bearer: request.headers.authorization,
                key: typeof request.headers["x-api-key"] === "string" ? request.headers["x-api-key"] : undefined,
                version: typeof request.headers["anthropic-version"] === "string" ? request.headers["anthropic-version"] : undefined,
                body: JSON.parse(body) as ModelBody,
            }
            calls.push(call)
            respond(call, response)
        })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    t.after(
        () =>
            new Promise<void>((resolve) => {
                server.close(() => resolve())
                server.closeAllConnections()
            }),
    )
    const address = server.address()
    assert.ok(address && typeof address === "object")
    return { baseUrl: `http://127.0.0.1:${address.port}/v1`, calls }
}

test("each preset uses its own protocol for connection tests and controlled workspace generation", async (t) => {
    for (const provider of ["deepseek", "openai", "anthropic", "custom"] as const) {
        await t.test(provider, async (t) => {
            const { app, login, createSource, createSqliteFile } = await createFixture(t)
            const cookie = await login()
            const rowName = `private-${provider}-record`
            const sourceId = await createSource(cookie, "private-source", createSqliteFile(provider, [rowName]))
            const document = { ...documentFor(sourceId), version: 2 }
            let mode: "normal" | "invalid-workspace" | "unauthorized" | "redirect" = "normal"
            const model = await providerFixture(t, (call, response) => {
                if (mode === "unauthorized") {
                    response.writeHead(401, { "content-type": "application/json" }).end(
                        JSON.stringify({
                            type: "error",
                            error: { type: "authentication_error", message: "raw-secret-model-error" },
                        }),
                    )
                    return
                }
                if (mode === "redirect") {
                    response.writeHead(302, { location: "https://do-not-follow.invalid/" }).end()
                    return
                }
                const user = call.body.messages.find((message) => message.role === "user")
                const context = JSON.parse(textContent(user?.content)) as { purpose?: string; results?: { ref: string; tool: string }[] }
                if (context.purpose === "connection_test") return reply(response, call, { ok: true })
                const evidence = context.results?.find(({ tool }) => tool === "describe_dataset")
                if (!evidence) return reply(response, call, { kind: "call", tool: "describe_dataset", args: { sourceId, tableName: "records" } })
                const draft = context.results?.find(({ tool }) => tool === "propose_workspace")
                if (draft) return reply(response, call, { kind: "finish", blocks: [
                    { kind: "text", text: "已根据可用字段生成预览。", refs: [evidence.ref] },
                    { kind: "draft", ref: draft.ref },
                ] })
                const candidate = mode === "invalid-workspace"
                    ? { ...document, components: [{ id: "bad", type: "html", html: "injected-script" }] }
                    : document
                reply(response, call, { kind: "call", tool: "propose_workspace", args: { mode: "create", candidate } })
            })
            const settings = {
                provider,
                baseUrl: model.baseUrl,
                model: AI_PROVIDER_PRESETS[provider].defaultModel || "test-model",
                apiKey: `${provider}-private-key`,
            }
            const saved = await app.inject({
                method: "PUT",
                url: "/api/settings/ai",
                headers: { ...WRITE_HEADERS, cookie },
                payload: settings,
            })
            assert.equal(saved.statusCode, 200)
            assert.equal(saved.json().provider, provider)
            const tested = await app.inject({
                method: "POST",
                url: "/api/settings/ai/test",
                headers: { ...WRITE_HEADERS, cookie },
                payload: { provider, baseUrl: model.baseUrl, model: settings.model },
            })
            assert.equal(tested.statusCode, 200, tested.body)
            assert.equal(tested.json().provider, provider)
            assert.equal(model.calls.length, 1)
            const first = model.calls[0]!
            assert.equal(first.body.model, settings.model)
            if (provider === "anthropic") {
                assert.equal(first.path, "/v1/messages")
                assert.equal(first.bearer, undefined)
                assert.equal(first.key, settings.apiKey)
                assert.equal(first.version, "2023-06-01")
                assert.equal(first.body.output_config?.format?.type, "json_schema")
                assert.equal(first.body.max_tokens, 2_048)
                assert.ok(textContent(first.body.system).includes("模型连接测试"))
            } else {
                assert.equal(first.path, "/v1/chat/completions")
                assert.equal(first.bearer, `Bearer ${settings.apiKey}`)
                assert.equal(first.key, undefined)
                if (provider === "openai") {
                    assert.equal(first.body.response_format?.type, "json_schema")
                    assert.equal(first.body.max_completion_tokens, 2_048)
                    assert.equal(first.body.max_tokens, undefined)
                } else {
                    assert.equal(first.body.tool_choice?.function.name, "confirm_model_connection")
                }
            }
            assert.ok(!JSON.stringify(first.body).includes(rowName))
            assert.ok(!JSON.stringify(first.body).includes("private-source"))
            const generate = () =>
                app.inject({
                    method: "POST",
                    url: assistantUrl,
                    headers: { ...WRITE_HEADERS, cookie },
                    payload: assistantInput({ instruction: "Show records", datasourceIds: [sourceId] }, {
                        provider, serviceId: provider, modelId: settings.model, serviceRevision: saved.json().revision,
                    }),
                })
            const generated = await generate()
            assert.equal(generated.statusCode, 200, generated.body)
            const draft = generated.json().blocks.find((block: { kind: string }) => block.kind === "draft")
            assert.deepEqual(draft.document, workspaceDocumentSchema.parse(document))
            assert.deepEqual(generated.json().blocks.map((block: { kind: string }) => block.kind), ["evidence", "text", "draft"])
            assert.equal(model.calls.length, 4)
            const generation = model.calls[1]!.body
            assert.ok(!JSON.stringify(generation).includes(rowName))
            if (provider === "openai" || provider === "deepseek") {
                assert.ok(generation.tools?.some((tool) => tool.function.name === "describe_dataset"))
                assert.ok(generation.tools?.some((tool) => tool.function.name === "finish_turn"))
                assert.equal(generation.tool_choice, "required")
                if (provider === "deepseek") assert.equal(generation.thinking?.type, "disabled")
            } else if (provider === "anthropic") {
                assert.equal(generation.output_config?.format?.type, "json_schema")
            } else {
                assert.equal(generation.response_format, undefined)
                assert.equal(generation.tools?.length, 1)
                assert.equal(generation.tools[0]?.function.name, "assistant_step")
                assert.ok(generation.tools[0]?.function.parameters.properties)
                assert.equal(generation.tool_choice?.function.name, "assistant_step")
            }
            const preview = await app.inject({
                method: "POST",
                url: "/api/workspaces/preview",
                headers: { ...WRITE_HEADERS, cookie },
                payload: draft.document.queries[0],
            })
            assert.equal(preview.statusCode, 200)
            assert.equal(preview.json().rows[0].name, rowName)
            mode = "invalid-workspace"
            const invalid = await generate()
            assert.equal(invalid.statusCode, 502)
            assert.ok(!invalid.body.includes("injected-script"))
            mode = "unauthorized"
            const before = model.calls.length
            const rejected = await app.inject({
                method: "POST",
                url: "/api/settings/ai/test",
                headers: { ...WRITE_HEADERS, cookie },
                payload: settings,
            })
            assert.equal(rejected.statusCode, 502)
            assert.equal(rejected.json().code, "ai_authentication_failed")
            assert.ok(!rejected.body.includes("raw-secret-model-error"))
            assert.ok(!rejected.body.includes(settings.apiKey))
            assert.equal(model.calls.length, before + 1)
            mode = "redirect"
            const redirect = await app.inject({
                method: "POST",
                url: "/api/settings/ai/test",
                headers: { ...WRITE_HEADERS, cookie },
                payload: settings,
            })
            assert.equal(redirect.json().code, "ai_endpoint_redirect")
            assert.equal(model.calls.length, before + 2)
        })
    }
})

test("legacy configurations stay custom and switching protocol cannot reuse a saved key", async (t) => {
    const { app, storage, login } = await createFixture(t)
    const cookie = await login()
    const model = await providerFixture(t, (call, response) => reply(response, call, { ok: true }))
    const legacy = storage.seal({ baseUrl: model.baseUrl, model: "legacy-model", apiKey: "legacy-secret" })
    storage.db.prepare("INSERT INTO settings(key, value) VALUES ('ai', ?)").run(legacy)
    const settings = await app.inject({ method: "GET", url: "/api/settings/ai", headers: { cookie } })
    assert.deepEqual(settings.json(), { configured: true, provider: "custom", baseUrl: model.baseUrl, model: "legacy-model", revision: 0 })
    assert.deepEqual(storage.db.prepare("SELECT value FROM settings WHERE key = 'ai'").get(), { value: legacy })
    for (const [url, method] of [
        ["/api/settings/ai/test", "POST"],
        ["/api/settings/ai", "PUT"],
    ] as const) {
        const rejected = await app.inject({
            method,
            url,
            headers: { ...WRITE_HEADERS, cookie },
            payload: { provider: "anthropic", baseUrl: model.baseUrl, model: "claude-sonnet-5-5" },
        })
        assert.equal(rejected.statusCode, 400)
        assert.equal(rejected.json().code, "ai_key_provider_changed")
        assert.ok(!rejected.body.includes("legacy-secret"))
    }
    assert.equal(model.calls.length, 0)
    const legacyTest = await app.inject({
        method: "POST",
        url: "/api/settings/ai/test",
        headers: { ...WRITE_HEADERS, cookie },
        payload: { baseUrl: model.baseUrl, model: "legacy-model" },
    })
    assert.equal(legacyTest.statusCode, 200)
    assert.equal(model.calls[0]?.bearer, "Bearer legacy-secret")
    const newTest = await app.inject({
        method: "POST",
        url: "/api/settings/ai/test",
        headers: { ...WRITE_HEADERS, cookie },
        payload: { provider: "anthropic", baseUrl: model.baseUrl, model: "claude-sonnet-5-5", apiKey: "new-provider-secret" },
    })
    assert.equal(newTest.statusCode, 200, newTest.body)
    assert.equal(model.calls[1]?.key, "new-provider-secret")
    assert.equal(model.calls[1]?.bearer, undefined)
    const unchanged = await app.inject({ method: "GET", url: "/api/settings/ai", headers: { cookie } })
    assert.equal(unchanged.json().provider, "custom")
    const unknown = await app.inject({
        method: "POST",
        url: "/api/settings/ai/test",
        headers: { ...WRITE_HEADERS, cookie },
        payload: { provider: "unregistered", baseUrl: model.baseUrl, model: "model", apiKey: "secret" },
    })
    assert.equal(unknown.statusCode, 400)
    assert.equal(model.calls.length, 2)
    const upgraded = await app.inject({
        method: "PUT",
        url: "/api/settings/ai",
        headers: { ...WRITE_HEADERS, cookie },
        payload: { provider: "anthropic", baseUrl: model.baseUrl, model: "claude-sonnet-5-5", apiKey: "new-provider-secret" },
    })
    assert.equal(upgraded.statusCode, 200)
    const profiles = await app.inject({ method: "GET", url: "/api/settings/ai/providers", headers: { cookie } })
    assert.equal(profiles.json().activeProvider, "custom")
    assert.equal(profiles.json().providers.filter((profile: { configured: boolean }) => profile.configured).length, 2)
    const legacyAgain = await app.inject({
        method: "POST",
        url: "/api/settings/ai/test",
        headers: { ...WRITE_HEADERS, cookie },
        payload: { baseUrl: model.baseUrl, model: "legacy-model" },
    })
    assert.equal(legacyAgain.statusCode, 200)
    assert.equal(model.calls[2]?.bearer, "Bearer legacy-secret", "Upgrading must preserve the previous provider's credential")
})

test("provider profiles persist independently and generation changes only after explicit activation", async (t) => {
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const sourceId = await createSource(cookie, "records", createSqliteFile("records", ["row"]))
    const model = await providerFixture(t, (call, response) => {
        const user = call.body.messages.find((message) => message.role === "user")
        const context = JSON.parse(textContent(user?.content)) as { purpose?: string }
        reply(response, call, context.purpose === "connection_test" ? { ok: true } : { kind: "finish", blocks: [{ kind: "text", text: "请补充说明", refs: [] }] })
    })
    const read = (url = "/api/settings/ai/providers") => app.inject({ method: "GET", url, headers: { cookie } })
    const write = (url: string, payload: object, method: "POST" | "PUT" = "POST") =>
        app.inject({ method, url, headers: { ...WRITE_HEADERS, cookie }, payload })
    const empty = await read()
    assert.equal(empty.json().activeProvider, null)
    assert.equal(empty.json().providers.length, 4)
    const first = await write(
        "/api/settings/ai",
        { provider: "deepseek", baseUrl: model.baseUrl, model: "ds-model", apiKey: "ds-secret" },
        "PUT",
    )
    assert.equal(first.statusCode, 200)
    assert.equal((await read()).json().activeProvider, "deepseek", "The first saved configuration becomes active")
    const saves = await Promise.all(
        ["openai", "anthropic"].map((provider) =>
            write(
                "/api/settings/ai",
                {
                    provider,
                    baseUrl: model.baseUrl,
                    model: `${provider}-model`,
                    apiKey: `${provider}-secret`,
                },
                "PUT",
            ),
        ),
    )
    assert.ok(saves.every((result) => result.statusCode === 200))
    const profiles = await read()
    assert.equal(profiles.json().activeProvider, "deepseek", "Saving another provider must not change the active one")
    assert.equal(profiles.json().providers.filter((profile: { configured: boolean }) => profile.configured).length, 3)
    assert.ok(!profiles.body.includes("secret"))
    assert.ok(!profiles.body.includes("apiKey"))
    const stored = storage.db.prepare("SELECT value FROM settings WHERE key = 'ai'").get() as { value: string }
    assert.ok(!stored.value.includes("secret"))
    assert.equal((storage.open(stored.value) as { version: number }).version, 4)

    const tested = await write("/api/settings/ai/test", { provider: "anthropic", baseUrl: model.baseUrl, model: "draft-model" })
    assert.equal(tested.statusCode, 200, tested.body)
    assert.equal(model.calls.at(-1)?.key, "anthropic-secret", "Inactive providers reuse only their own stored credential")
    assert.equal((await read()).json().activeProvider, "deepseek")
    assert.equal(
        (await read()).json().providers.find((profile: { provider: string }) => profile.provider === "anthropic").model,
        "anthropic-model",
    )
    const generate = async () => write(assistantUrl, turnPayload(sourceId, (await read()).json()))
    assert.equal((await generate()).statusCode, 200)
    assert.equal(model.calls.at(-1)?.bearer, "Bearer ds-secret")
    for (const provider of ["openai", "anthropic", "deepseek"] as const) {
        const activated = await write("/api/settings/ai/active", { provider })
        assert.equal(activated.statusCode, 200)
        assert.equal(activated.json().activeProvider, provider)
        assert.ok(!activated.body.includes("secret"))
        assert.equal((await read("/api/settings/ai")).json().provider, provider)
        assert.equal((await generate()).statusCode, 200)
        const call = model.calls.at(-1)!
        assert.equal(
            provider === "anthropic" ? call.key : call.bearer,
            provider === "anthropic" ? "anthropic-secret" : `Bearer ${provider === "deepseek" ? "ds" : "openai"}-secret`,
        )
    }
    const missing = await write("/api/settings/ai/active", { provider: "custom" })
    assert.equal(missing.statusCode, 400)
    assert.equal(missing.json().code, "ai_provider_not_configured")
    assert.equal((await read()).json().activeProvider, "deepseek")
    assert.equal((await write("/api/settings/ai/active", { provider: "unregistered" })).statusCode, 400)
    assert.equal((await app.inject({ method: "GET", url: "/api/settings/ai/providers" })).statusCode, 401)
    assert.equal(
        (await app.inject({ method: "POST", url: "/api/settings/ai/active", headers: WRITE_HEADERS, payload: { provider: "openai" } }))
            .statusCode,
        401,
    )
    assert.equal(
        (
            await app.inject({
                method: "POST",
                url: "/api/settings/ai/active",
                headers: { ...WRITE_HEADERS, cookie, origin: "https://untrusted.example" },
                payload: { provider: "openai" },
            })
        ).statusCode,
        403,
    )
    assert.equal((await read()).json().activeProvider, "deepseek")
})

test("all registered model IDs reach their native SDK unchanged and per-request selection preserves global defaults", async (t) => {
    const { app, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const sourceId = await createSource(cookie, "records", createSqliteFile("records", ["row"]))
    const model = await providerFixture(t, (call, response) => {
        const user = call.body.messages.find((message) => message.role === "user")
        const context = JSON.parse(textContent(user?.content)) as { purpose?: string }
        reply(response, call, context.purpose === "connection_test" ? { ok: true } : { kind: "finish", blocks: [{ kind: "text", text: "请补充说明", refs: [] }] })
    })
    const write = (url: string, payload: object, method: "POST" | "PUT" = "POST") =>
        app.inject({ method, url, headers: { ...WRITE_HEADERS, cookie }, payload })
    const read = () => app.inject({ method: "GET", url: "/api/settings/ai/providers", headers: { cookie } })
    for (const provider of ["deepseek", "openai", "anthropic"] as const) {
        const result = await write(
            "/api/settings/ai/providers",
            {
                provider,
                baseUrl: model.baseUrl,
                apiKey: `${provider}-key`,
                defaultModel: AI_PROVIDER_PRESETS[provider].defaultModel,
                models: initialAiModels(provider),
            },
            "PUT",
        )
        assert.equal(result.statusCode, 200, result.body)
        assert.ok(!result.body.includes("apiKey"))
    }
    assert.deepEqual(AI_PROVIDER_PRESETS.deepseek.models, ["deepseek-flash"])
    await write("/api/settings/ai/active", { provider: "openai" })
    const beforeSelections = (await read()).json()
    for (const provider of ["deepseek", "openai", "anthropic"] as const) {
        for (const modelId of AI_PROVIDER_PRESETS[provider].models) {
            const generated = await write(assistantUrl, turnPayload(sourceId, beforeSelections, { provider, modelId }))
            assert.equal(generated.statusCode, 200, generated.body)
            assert.equal(model.calls.at(-1)?.body.model, modelId)
            assert.equal(model.calls.at(-1)?.path, provider === "anthropic" ? "/v1/messages" : "/v1/chat/completions")
            assert.equal(
                provider === "anthropic" ? model.calls.at(-1)?.key : model.calls.at(-1)?.bearer,
                provider === "anthropic" ? `${provider}-key` : `Bearer ${provider}-key`,
            )
            const tested = await write("/api/settings/ai/test", { provider, baseUrl: model.baseUrl, model: modelId })
            assert.equal(tested.statusCode, 200, tested.body)
            assert.equal(model.calls.at(-1)?.body.model, modelId)
        }
    }
    assert.deepEqual((await read()).json(), beforeSelections)
    const generateDefault = async () => write(assistantUrl, turnPayload(sourceId, (await read()).json()))
    assert.equal((await generateDefault()).statusCode, 200)
    assert.equal(model.calls.at(-1)?.body.model, "gpt-5.4-mini")
    const profile = { provider: "openai", baseUrl: model.baseUrl, defaultModel: "gpt-5.4", models: initialAiModels("openai"),
        revision: beforeSelections.providers.find((item: { provider: string }) => item.provider === "openai").revision }
    const saved = await write("/api/settings/ai/providers", profile, "PUT")
    assert.equal(saved.statusCode, 200)
    assert.equal((await generateDefault()).statusCode, 200)
    assert.equal(model.calls.at(-1)?.body.model, "gpt-5.4")
    const disabled = { ...profile, revision: saved.json().providers.find((item: { provider: string }) => item.provider === "openai").revision, models: profile.models.map((item) => ({ ...item, enabled: item.id !== "gpt-5.4-mini" })) }
    assert.equal((await write("/api/settings/ai/providers", disabled, "PUT")).statusCode, 200)
    const count = model.calls.length
    for (const aiModel of [
        { provider: "openai", modelId: "gpt-5.4-mini" },
        { provider: "openai", modelId: "unregistered-model" },
        { provider: "custom", modelId: "test-model" },
        { provider: "openai", modelId: "gpt-5.4", baseUrl: "http://do-not-contact.invalid" },
    ]) {
        const rejected = await write(assistantUrl, turnPayload(sourceId, (await read()).json(), aiModel))
        assert.equal(rejected.statusCode, 400)
    }
    assert.equal(model.calls.length, count, "Rejected selections must not contact any model service")
    assert.equal((await read()).json().activeProvider, "openai")
    assert.equal((await generateDefault()).statusCode, 200)
    assert.equal(model.calls.at(-1)?.body.model, "gpt-5.4")
})

test("model lists enforce unique IDs, enabled defaults, endpoint key boundaries and authenticated writes", async (t) => {
    const { app, storage, login } = await createFixture(t)
    const cookie = await login()
    const payload = {
        provider: "openai",
        baseUrl: "http://127.0.0.1:1/v1",
        defaultModel: "gpt-5.4-mini",
        models: initialAiModels("openai"),
        apiKey: "profile-secret",
    }
    const write = (input: object, headers: Record<string, string> = { ...WRITE_HEADERS, cookie }) =>
        app.inject({ method: "PUT", url: "/api/settings/ai/providers", headers, payload: input })
    assert.equal((await write(payload)).statusCode, 200)
    const before = storage.db.prepare("SELECT value FROM settings WHERE key = 'ai'").get()
    for (const invalid of [
        { ...payload, models: [] },
        { ...payload, models: [payload.models[0], payload.models[0]] },
        { ...payload, defaultModel: "unregistered" },
        { ...payload, models: payload.models.map((item) => ({ ...item, enabled: false })) },
        { ...payload, models: [{ id: "", label: "", enabled: true }] },
        { ...payload, models: [{ ...payload.models[0], apiKey: "nested-key" }] },
    ])
        assert.equal((await write(invalid)).statusCode, 400)
    const changedEndpoint = await write({ ...payload, revision: 1, apiKey: undefined, baseUrl: "http://127.0.0.1:2/v1" })
    assert.equal(changedEndpoint.json().code, "ai_key_endpoint_changed")
    const changedProvider = await write({ ...payload, apiKey: undefined, provider: "anthropic" })
    assert.equal(changedProvider.json().code, "ai_key_provider_changed")
    assert.equal((await write(payload, WRITE_HEADERS)).statusCode, 401)
    assert.equal((await write(payload, { ...WRITE_HEADERS, cookie, origin: "https://untrusted.example" })).statusCode, 403)
    assert.deepEqual(storage.db.prepare("SELECT value FROM settings WHERE key = 'ai'").get(), before)
})

test("two services with the same endpoint and model ID select independent credentials and defaults", async (t) => {
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const sourceId = await createSource(cookie, "orders", createSqliteFile("orders", ["sample"]))
    const model = await providerFixture(t, (call, response) => {
        const user = call.body.messages.find((message) => message.role === "user")
        const context = JSON.parse(textContent(user?.content)) as { purpose?: string }
        reply(response, call, context.purpose === "connection_test" ? { ok: true } : { kind: "finish", blocks: [{ kind: "text", text: "请补充说明", refs: [] }] })
    })
    const [first, second] = [randomUUID(), randomUUID()] as const
    const profile = {
        provider: "custom",
        baseUrl: model.baseUrl,
        defaultModel: "common",
        models: [{ id: "common", label: "Common", enabled: true }],
        revision: 0,
    }
    const save = (fields: object) =>
        app.inject({ method: "PUT", url: "/api/settings/ai/providers", headers, payload: { ...profile, ...fields } })
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, headers, payload })
    const generate = async (aiModel?: Record<string, unknown>) => {
        const settings = await app.inject({ method: "GET", url: "/api/settings/ai/providers", headers })
        return post(assistantUrl, turnPayload(sourceId, settings.json(), aiModel))
    }
    const connection = { provider: "custom", baseUrl: model.baseUrl, model: "common" }
    const testUrl = "/api/settings/ai/test"
    const activateUrl = "/api/settings/ai/active"
    const created = await save({ serviceId: first, serviceName: "  Alpha  ", apiKey: "alpha-secret" })
    assert.equal(created.statusCode, 200)
    assert.equal(created.json().activeServiceId, first)
    const beta = { serviceId: second, serviceName: "Beta" }
    assert.equal((await save(beta)).json().code, "ai_key_required")
    assert.equal((await post(testUrl, { ...connection, serviceId: second })).json().code, "ai_key_required")
    assert.equal(model.calls.length, 0)
    const added = await save({ ...beta, apiKey: "beta-secret" })
    assert.equal(added.statusCode, 200)
    assert.doesNotMatch(added.body, /secret|apiKey/)
    const state = aiProvidersStateSchema.parse(added.json())
    assert.equal(state.activeServiceId, first)
    assert.deepEqual(
        state.providers.filter((item) => item.configured).map((item) => [item.serviceId, item.serviceName, item.revision]),
        [
            [first, "Alpha", 1],
            [second, "Beta", 1],
        ],
    )
    for (const [serviceId, key] of [
        [first, "alpha-secret"],
        [second, "beta-secret"],
    ] as const) {
        const tested = await post(testUrl, { ...connection, serviceId })
        assert.equal(tested.statusCode, 200, tested.body)
        assert.equal(model.calls.at(-1)?.bearer, `Bearer ${key}`)
        assert.equal((await generate({ provider: "custom", serviceId, modelId: "common" })).statusCode, 200)
        assert.equal(model.calls.at(-1)?.bearer, `Bearer ${key}`)
    }
    assert.equal((await generate()).statusCode, 200)
    assert.equal(model.calls.at(-1)?.bearer, "Bearer alpha-secret")
    const switched = await post(activateUrl, { provider: "custom", serviceId: second })
    assert.equal(switched.json().activeServiceId, second)
    assert.equal((await generate()).statusCode, 200)
    assert.equal(model.calls.at(-1)?.bearer, "Bearer beta-secret")
    assert.equal(readAiConfig(storage)?.apiKey, "beta-secret")
    const edited = await save({ serviceId: first, serviceName: "Alpha 2", revision: 1, apiKey: "new-alpha-secret" })
    assert.equal(edited.statusCode, 200)
    assert.equal(edited.json().activeServiceId, second)
    assert.equal((await save({ serviceId: first, serviceName: "Alpha", revision: 1 })).statusCode, 409)
    const unchanged = await save({ ...beta, revision: 1 })
    assert.equal(unchanged.statusCode, 200)
    assert.equal((await post(testUrl, { ...connection, serviceId: first })).statusCode, 200)
    assert.equal(model.calls.at(-1)?.bearer, "Bearer new-alpha-secret")
    assert.equal((await post(testUrl, { ...connection, serviceId: second })).statusCode, 200)
    assert.equal(model.calls.at(-1)?.bearer, "Bearer beta-secret")
})

test("service identity, name and protocol are checked before contacting a model or changing a saved profile", async (t) => {
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const sourceId = await createSource(cookie, "records", createSqliteFile("records", ["sample"]))
    const model = await providerFixture(t, (call, response) => reply(response, call, { ok: true }))
    const serviceId = randomUUID()
    const payload = {
        serviceId,
        serviceName: "Orders",
        provider: "openai",
        baseUrl: model.baseUrl,
        defaultModel: "common",
        models: [{ id: "common", label: "Common", enabled: true }],
        apiKey: "orders-secret",
    }
    const save = (fields: object) =>
        app.inject({ method: "PUT", url: "/api/settings/ai/providers", headers, payload: { ...payload, ...fields } })
    const post = (url: string, body: object) => app.inject({ method: "POST", url, headers, payload: body })
    assert.equal((await save({})).statusCode, 200)
    assert.equal(readAiConfig(storage, "openai")?.apiKey, "orders-secret")
    const stored = () => storage.db.prepare("SELECT value FROM settings WHERE key = 'ai'").get()
    const before = stored()
    for (const serviceName of [" ", "x".repeat(81), undefined]) {
        assert.equal((await save({ serviceName, serviceId: randomUUID() })).statusCode, 400)
    }
    const duplicate = await save({ serviceName: " orders ", serviceId: randomUUID() })
    assert.equal(duplicate.statusCode, 409)
    assert.equal(duplicate.json().code, "ai_service_name_conflict")
    assert.equal((await save({ serviceId: "openai", provider: "custom" })).statusCode, 400)
    assert.equal((await save({ provider: "custom", revision: 1 })).statusCode, 400)
    const changedUrl = { baseUrl: model.baseUrl + "/other", apiKey: undefined }
    assert.equal((await save({ ...changedUrl, revision: 1 })).json().code, "ai_key_endpoint_changed")
    const testConnection = (fields: object) =>
        post("/api/settings/ai/test", { provider: "openai", serviceId, baseUrl: model.baseUrl, model: "common", ...fields })
    assert.equal((await testConnection(changedUrl)).json().code, "ai_key_endpoint_changed")
    assert.equal((await testConnection({ provider: "custom", apiKey: "fresh-secret" })).statusCode, 400)
    assert.equal((await testConnection({ serviceId: undefined })).json().code, "ai_service_id_required")
    for (const selection of [
        { provider: "custom", serviceId },
        { provider: "openai", serviceId: randomUUID() },
        { provider: "openai", serviceId: "not-an-id" },
    ]) {
        assert.equal((await post("/api/settings/ai/active", selection)).statusCode, 400)
        const rejected = await post(assistantUrl, {
            ...assistantInput({ instruction: "Show records", datasourceIds: [sourceId] }),
            aiModel: { ...selection, serviceRevision: 1, modelId: "common" },
        })
        assert.equal(rejected.statusCode, 400)
    }
    assert.equal(model.calls.length, 0)
    assert.deepEqual(stored(), before)
})

test("v3 profiles keep their IDs, keys, model lists and revisions alongside a new same-protocol service", async (t) => {
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const sourceId = await createSource(cookie, "records", createSqliteFile("records", ["sample"]))
    const model = await providerFixture(t, (call, response) => reply(response, call, { ok: true }))
    const original = {
        provider: "custom",
        baseUrl: model.baseUrl,
        defaultModel: "a",
        models: [
            { id: "a", label: "Primary", enabled: true },
            { id: "b", label: "Secondary", enabled: false },
        ],
        revision: 1,
    }
    const previous = storage.seal({
        version: 3,
        activeProvider: "custom",
        profiles: { custom: { ...original, apiKey: "original-secret" } },
    })
    storage.db.prepare("INSERT INTO settings(key, value) VALUES ('ai', ?)").run(previous)
    const read = (url = "/api/settings/ai") => app.inject({ method: "GET", url, headers: { cookie } })
    const stored = () => storage.db.prepare("SELECT value FROM settings WHERE key = 'ai'").get() as { value: string }
    const legacy = aiProvidersStateSchema.parse((await read("/api/settings/ai/providers")).json())
    assert.equal(legacy.activeServiceId, "custom")
    const profile = legacy.providers.find((entry) => entry.configured)
    assert.ok(profile?.configured)
    assert.equal(profile.serviceId, "custom")
    assert.equal(profile.serviceName, AI_PROVIDER_PRESETS.custom.label)
    assert.deepEqual(profile.models, original.models)
    assert.equal(profile.revision, 1)
    assert.equal(stored().value, previous)
    const serviceId = randomUUID()
    const saved = await app.inject({
        method: "PUT",
        url: "/api/settings/ai/providers",
        headers,
        payload: { ...original, serviceId, serviceName: "Another", revision: 0, apiKey: "another-secret" },
    })
    assert.equal(saved.statusCode, 200)
    assert.equal(saved.json().activeServiceId, "custom")
    assert.doesNotMatch(stored().value, /secret/)
    const activated = await app.inject({
        method: "POST",
        url: "/api/settings/ai/active",
        headers,
        payload: { provider: "custom", serviceId },
    })
    assert.equal(activated.statusCode, 200)
    const current = await read()
    assert.equal(current.json().serviceId, serviceId)
    assert.doesNotMatch(current.body, /secret|apiKey/)
    const putLegacy = (id?: string) =>
        app.inject({
            method: "PUT",
            url: "/api/settings/ai",
            headers,
            payload: { serviceId: id, provider: "custom", baseUrl: original.baseUrl, model: "b", revision: 1 },
        })
    assert.equal((await putLegacy()).json().code, "ai_service_id_required")
    const otherSession = await login()
    const switchedBack = await app.inject({
        method: "POST",
        url: "/api/settings/ai/active",
        headers: { ...WRITE_HEADERS, cookie: otherSession },
        payload: { provider: "custom", serviceId: "custom" },
    })
    assert.equal(switchedBack.json().activeServiceId, "custom")
    assert.equal((await read()).json().serviceId, "custom")
    const beforeStaleWrite = stored().value
    // An old client drops the UUID it read earlier. Both profiles still have revision 1.
    const staleWrite = await putLegacy()
    assert.equal(staleWrite.statusCode, 409)
    assert.equal(staleWrite.json().code, "ai_service_id_required")
    const ambiguous = [
        { method: "PUT", url: "/api/settings/ai/providers", payload: original },
        { method: "POST", url: "/api/settings/ai/active", payload: { provider: "custom" } },
        { method: "POST", url: "/api/settings/ai/test", payload: { provider: "custom", baseUrl: model.baseUrl, model: "a" } },

    ] as const
    for (const request of ambiguous) {
        const rejected = await app.inject({ ...request, headers })
        assert.equal(rejected.statusCode, 409, request.url)
        assert.equal(rejected.json().code, "ai_service_id_required")
    }
    assert.equal(model.calls.length, 0)
    const partialSelection = await app.inject({
        method: "POST",
        url: assistantUrl,
        headers,
        payload: {
            ...assistantInput({ instruction: "Show records", datasourceIds: [sourceId] }),
            aiModel: { provider: "custom", modelId: "a", serviceRevision: 1 },
        },
    })
    assert.equal(partialSelection.statusCode, 400)
    assert.equal(model.calls.length, 0)
    assert.equal(stored().value, beforeStaleWrite)
    const update = await putLegacy(serviceId)
    assert.equal(update.statusCode, 200)
    assert.equal(update.json().revision, 2)
    const upgraded = storage.open(stored().value) as { version: number; profiles: Record<string, typeof original & { apiKey: string }> }
    assert.equal(upgraded.version, 4)
    assert.equal(upgraded.profiles.custom?.apiKey, "original-secret")
    assert.equal(upgraded.profiles.custom?.revision, 1)
    assert.deepEqual(upgraded.profiles.custom?.models, original.models)
    assert.equal(upgraded.profiles[serviceId]?.apiKey, "another-secret")
    assert.equal(upgraded.profiles[serviceId]?.defaultModel, "b")
    assert.equal((await putLegacy("custom")).statusCode, 200)
})

test("v2 provider configurations upgrade on write without losing keys, defaults or existing models", async (t) => {
    const { app, storage, login } = await createFixture(t)
    const cookie = await login()
    const previous = storage.seal({
        version: 2,
        activeProvider: "openai",
        profiles: {
            openai: { provider: "openai", baseUrl: "http://127.0.0.1:1/v1", model: "account-model", apiKey: "openai-secret" },
            deepseek: { provider: "deepseek", baseUrl: "http://127.0.0.1:2/v1", model: "deepseek-flash", apiKey: "deepseek-secret" },
        },
    })
    storage.db.prepare("INSERT INTO settings(key, value) VALUES ('ai', ?)").run(previous)
    const read = await app.inject({ method: "GET", url: "/api/settings/ai/providers", headers: { cookie } })
    const openai = read.json().providers.find((item: { provider: string }) => item.provider === "openai")
    assert.equal(openai.defaultModel, "account-model")
    assert.deepEqual(
        openai.models.filter((item: { enabled: boolean }) => item.enabled),
        [{ id: "account-model", label: "account-model", enabled: true }],
    )
    assert.deepEqual(storage.db.prepare("SELECT value FROM settings WHERE key = 'ai'").get(), { value: previous })
    const saved = await app.inject({
        method: "PUT",
        url: "/api/settings/ai/providers",
        headers: { ...WRITE_HEADERS, cookie },
        payload: {
            provider: "openai",
            baseUrl: openai.baseUrl,
            revision: openai.revision,
            models: openai.models,
            defaultModel: openai.defaultModel,
        },
    })
    assert.equal(saved.statusCode, 200)
    const row = storage.db.prepare("SELECT value FROM settings WHERE key = 'ai'").get() as { value: string }
    const upgraded = storage.open(row.value) as { version: number; profiles: Record<string, { apiKey: string; defaultModel: string }> }
    assert.equal(upgraded.version, 4)
    assert.equal(upgraded.profiles.openai?.apiKey, "openai-secret")
    assert.equal(upgraded.profiles.deepseek?.apiKey, "deepseek-secret")
    assert.equal(upgraded.profiles.openai?.defaultModel, "account-model")
})

test("custom model IDs never inherit built-in object labels", () => {
    for (const id of ["constructor", "toString", "__proto__"]) {
        assert.deepEqual(initialAiModels("custom", id), [{ id, label: id, enabled: true }])
    }
})
