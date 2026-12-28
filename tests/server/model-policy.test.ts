import assert from "node:assert/strict"
import { fork } from "node:child_process"
import { once } from "node:events"
import { test } from "node:test"
import { z } from "zod"
import { ModelPolicy } from "../../server/ai/model-policy.js"
import type { RequestSizes, TokenUsage } from "../../shared/schemas/assistant-trace.js"
import { ConfiguredWorkspaceModel, descriptionGenerator, testAiConnection } from "../../server/ai/provider.js"
import { aiFailure } from "../../server/ai/failure.js"
import { assistantInput } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { fixtureServiceId, seedModelService } from "../fixtures/model-service.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const origin = "https://model.test"
const config = { provider: "custom" as const, model: "test-model", baseUrl: origin + "/v1", apiKey: "temporary-test-key" }
const blocked = { reason: "ai_endpoint_blocked" }
const exhausted = { reason: "ai_daily_budget_exhausted" }
const signal = new AbortController().signal
const options = { signal, tools: { lookup: { inputSchema: z.strictObject({}) } }, beforeSend() {} }
const day = "2026-12-18"
const clock = () => new Date(day + "T12:00:00Z")

test("a skipped ledger update cannot authorize an outbound request", async t => {
    const { storage } = await createFixture(t)
    storage.db.exec("CREATE TRIGGER skip_usage BEFORE UPDATE ON ai_daily_usage BEGIN SELECT RAISE(IGNORE); END")
    for (const dailyRequests of [0, 1]) {
        const policy = new ModelPolicy(storage.db, { dailyRequests }, clock)
        assert.throws(() => policy.reserve(origin, 30, 40), { reason: "ai_usage_unavailable" })
        assert.equal(policy.snapshot().requests, 0)
    }
})

test("concurrent processes reserve the same daily ledger before dispatch, including an interrupted call", async t => {
    const { storage } = await createFixture(t)
    const consume = async () => {
        const child = fork(new URL("./fixtures/model-reservation.ts", import.meta.url), [storage.db.name], {
            execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"],
        })
        const [code] = await once(child, "exit")
        return code
    }
    assert.deepEqual((await Promise.all([consume(), consume()])).sort(), [0, 10])
    const restarted = new ModelPolicy(storage.db, { dailyTokens: 100 }, clock)
    assert.deepEqual(restarted.snapshot(), {
        day, requests: 1, tokens: 0, reserved: 100, denied: 1, dailyRequests: undefined, dailyTokens: 100,
    })
    assert.throws(() => restarted.reserve(origin, 1, 1), exhausted)
})

test("settlement is idempotent, charged to the original day and scoped to the installation", async t => {
    const { storage } = await createFixture(t)
    const other = await createFixture(t)
    let date = clock()
    const policy = new ModelPolicy(storage.db, { dailyTokens: 100 }, () => date)
    const settle = policy.reserve(origin, 40, 30)
    assert.throws(() => policy.reserve(origin, 20, 11), exhausted)
    assert.equal(new ModelPolicy(other.storage.db, {}, clock).snapshot().requests, 0)
    date = new Date("2026-12-19T00:00:00Z")
    assert.equal(policy.snapshot().requests, 0)
    settle({ inputTokens: 4, outputTokens: 7 })
    settle({ inputTokens: 5, outputTokens: 9 })
    assert.equal(policy.snapshot().tokens, 0)
    date = clock()
    assert.equal(policy.snapshot().tokens, 11)
    assert.equal(policy.snapshot().reserved, 0)
    for (const missing of [undefined, { inputTokens: 1 }, { inputTokens: 0, outputTokens: 0 }, { inputTokens: -1, outputTokens: 4 }]) {
        policy.reserve(origin, 4, 6)(missing)
    }
    assert.equal(policy.snapshot().tokens, 51)
    policy.reserve(origin, 39, 10)({ inputTokens: 52, outputTokens: 8 })
    assert.equal(policy.snapshot().tokens, 111)
    assert.throws(() => policy.reserve(origin, 1, 1), exhausted)
})

test("transport checks exact HTTPS origins for every supported provider before network access", async t => {
    const { storage } = await createFixture(t)
    const policy = new ModelPolicy(storage.db, { allowedOrigins: [origin] }, clock)
    const network = t.mock.method(globalThis, "fetch", async () => Response.error())
    const model = new ConfiguredWorkspaceModel({ ...config, baseUrl: "https://other.test" }, undefined, undefined, policy)
    for (const provider of ["openai", "deepseek", "custom", "anthropic"] as const) {
        await assert.rejects(testAiConnection({ ...config, provider, baseUrl: "https://other.test/v1" }, signal, policy), blocked)
    }
    let sent = 0
    const observed = { ...options, onDispatch() { sent++ } }
    await assert.rejects(model.request({}, observed), blocked)
    await assert.rejects(model.planEdit({}, observed), blocked)
    assert.equal(sent, 0)
    const describe = descriptionGenerator({ ...config, baseUrl: "https://model.test:8443" }, policy)
    await assert.rejects(describe([{ table: "orders", index: 1 }], signal, () => {}), blocked)
    assert.throws(() => policy.reserve("http://model.test/test", 10, 10), blocked)
    assert.throws(() => policy.reserve("https://model.test.other.test/test", 10, 10), blocked)
    assert.throws(() => new ModelPolicy(storage.db, { allowedOrigins: [] }).reserve(origin, 1, 1), blocked)
    assert.equal(network.mock.callCount(), 0)
    assert.equal(policy.snapshot().requests, 0)
    assert.ok(policy.snapshot().denied >= 9)
})

test("connection, descriptions, workspace planning and requests share quotas and preserve SDK usage callbacks", async t => {
    const { storage } = await createFixture(t)
    const policy = new ModelPolicy(storage.db, { allowedOrigins: [origin], dailyRequests: 4, dailyTokens: 200_000 }, clock)
    const call = { kind: "call", tool: "lookup", args: {} }
    const descriptions = { descriptions: [
        { index: 1, text: "订单" },
        { index: 2, text: "订单状态", analysis: {
            sensitivity: "normal", businessRole: "订单状态", reason: "业务分类", dictionary: true,
        } },
    ] }
    const answers = [chatToolReply({ ok: true }, "confirm_model_connection"), chatToolReply(descriptions, "fill_descriptions"),
        chatToolReply(call, "assistant_step"), chatToolReply(call, "assistant_step")]
    const caps: number[] = []
    const observed: number[] = []
    t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit) => {
        const cap = JSON.parse(String(init.body)).max_tokens
        caps.push(cap)
        assert.equal(policy.snapshot().reserved, cap + Buffer.byteLength(String(init.body)))
        return Response.json({ ...answers.shift(), usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 } })
    })
    assert.ok((await testAiConnection(config, signal, policy)).ok)
    const generate = descriptionGenerator(config, policy)
    assert.deepEqual(await generate([{ table: "orders", index: 1 }, { table: "orders", field: "status", index: 2 }], signal, () => {}), descriptions)
    const model = new ConfiguredWorkspaceModel(config, undefined, usage => observed.push(usage.inputTokens!), policy)
    const sends: number[] = []
    const observedOptions = { ...options, onDispatch(bytes: number) { sends.push(bytes) } }
    assert.deepEqual(await model.planEdit({}, observedOptions), call)
    assert.deepEqual(await model.request({}, observedOptions), call)
    await assert.rejects(model.request({ correction: "retry" }, observedOptions), exhausted)
    assert.equal(sends.length, 2)
    assert.ok(sends.every(bytes => bytes > 0))
    // One batch may now include analysis and a reason for each of 40 fields.
    assert.deepEqual(caps, [256, 8192, 8192, 8192])
    assert.deepEqual(observed, [11, 11])
    assert.deepEqual(policy.snapshot(), {
        day, requests: 4, tokens: 64, reserved: 0, denied: 1, dailyRequests: 4, dailyTokens: 200_000,
    })
})

test("a rejected tool choice still records provider usage once, before validation, without exposing raw provider data", async t => {
    const { storage } = await createFixture(t)
    const policy = new ModelPolicy(storage.db, { allowedOrigins: [origin] }, clock)
    const network = t.mock.method(globalThis, "fetch", async () => Response.json({
        choices: [{ index: 0, message: { role: "assistant", content: "private-response" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 20, prompt_cache_hit_tokens: 12, completion_tokens: 6,
            completion_tokens_details: { reasoning_tokens: 4 }, private: "private-provider-extra" },
    }))
    const usage: TokenUsage[] = []
    const sizes: RequestSizes[] = []
    const model = new ConfiguredWorkspaceModel({ ...config, provider: "deepseek" }, "private-system", u => usage.push(u), policy)
    await assert.rejects(model.request({ user: "private-goal" }, {
        ...options, onDispatch(_, parts) { if (parts) sizes.push(parts) },
    }), { reason: "ai_invalid_tool_call" })
    assert.equal(network.mock.callCount(), 1)
    assert.deepEqual(usage, [{ inputTokens: 20, outputTokens: 6, cacheReadTokens: 12,
        cacheWriteTokens: undefined, noCacheTokens: 8, reasoningTokens: 4 }])
    assert.equal(policy.snapshot().tokens, 26)
    assert.equal(policy.snapshot().reserved, 0)
    assert.equal(sizes.length, 1)
    assert.ok(sizes[0]?.toolBytes && sizes[0]?.systemBytes && sizes[0]?.contextBytes)
    assert.doesNotMatch(JSON.stringify({ sizes, usage }), /private-/)
})

test("missing provider details remain unknown and the local reservation never becomes reported usage", async t => {
    const { storage } = await createFixture(t)
    const policy = new ModelPolicy(storage.db, {}, clock)
    const usage: TokenUsage[] = []
    const replies = [{ prompt_tokens: 21, completion_tokens: 5 }, undefined]
    t.mock.method(globalThis, "fetch", async () => Response.json({ ...chatToolReply({}, "lookup"), usage: replies.shift() }))
    const model = new ConfiguredWorkspaceModel({ ...config, provider: "deepseek" }, undefined, u => usage.push(u), policy)
    await model.request({}, options)
    await model.request({}, options)
    assert.equal(usage.length, 2)
    assert.equal(usage[0]?.inputTokens, 21)
    assert.equal(usage[0]?.cacheReadTokens, undefined)
    assert.equal(usage[0]?.noCacheTokens, undefined)
    assert.equal(usage[1]?.inputTokens, undefined)
    assert.equal(usage[1]?.outputTokens, undefined)
    assert.ok(policy.snapshot().tokens > 26)
})

test("redirect, network failure and missing usage keep a conservative charge without retaining request content", async t => {
    const { storage } = await createFixture(t)
    const policy = new ModelPolicy(storage.db, { allowedOrigins: [origin] }, clock)
    let expected = 0
    let calls = 0
    t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit) => {
        assert.equal(init.redirect, "manual")
        expected += Buffer.byteLength(String(init.body)) + 256
        calls++
        if (calls === 1) return Response.redirect("https://redirect.test", 307)
        if (calls === 2) throw new Error("sensitive-provider-response")
        return Response.json(chatToolReply({ ok: true }, "confirm_model_connection"))
    })
    await assert.rejects(testAiConnection(config, signal, policy), { reason: "ai_endpoint_redirect" })
    await assert.rejects(testAiConnection(config, signal, policy), { reason: "ai_connection_failed" })
    assert.ok((await testAiConnection(config, signal, policy)).ok)
    assert.equal(calls, 3)
    assert.equal(policy.snapshot().tokens, expected)
    assert.equal(policy.snapshot().reserved, 0)
    assert.deepEqual(storage.db.prepare("SELECT * FROM ai_daily_usage").all(), [{ day, requests: 3, tokens: expected, reserved: 0, denied: 0 }])
})

test("preflight rejections cost nothing, while cancellation after dispatch does not refund an unknown charge", async t => {
    const { storage } = await createFixture(t)
    const policy = new ModelPolicy(storage.db, { dailyRequests: 1 }, clock)
    const controller = new AbortController()
    const network = t.mock.method(globalThis, "fetch", async () => {
        controller.abort()
        throw controller.signal.reason
    })
    const model = new ConfiguredWorkspaceModel(config, undefined, undefined, policy)
    await assert.rejects(model.request({}, {
        ...options, beforeSend() { throw aiFailure("ai_source_scope_changed") },
    }), { reason: "ai_source_scope_changed" })
    assert.equal(policy.snapshot().requests, 0)
    await assert.rejects(testAiConnection(config, controller.signal, policy), { reason: "ai_cancelled" })
    assert.equal(policy.snapshot().requests, 1)
    assert.equal(policy.snapshot().reserved, 0)
    assert.ok(policy.snapshot().tokens > 256)
    await assert.rejects(model.planEdit({}, options), exhausted)
    assert.equal(network.mock.callCount(), 1)
})

test("the public connection, description and assistant routes honor their installation limits before every send", async t => {
    const prior = process.env.SHURIVA_AI_DAILY_REQUESTS
    process.env.SHURIVA_AI_DAILY_REQUESTS = "0"
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t).finally(() => {
        if (prior === undefined) delete process.env.SHURIVA_AI_DAILY_REQUESTS
        else process.env.SHURIVA_AI_DAILY_REQUESTS = prior
    })
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    seedModelService(storage, config)
    const sourceId = await createSource(cookie, "记录库", createSqliteFile("records", ["private-row"]))
    const network = t.mock.method(globalThis, "fetch", async () => Response.error())
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, headers, payload })
    const probe = await post("/api/settings/ai/test", { ...config, serviceId: fixtureServiceId })
    const descriptions = await post("/api/datasources/" + sourceId + "/descriptions", {})
    const assistant = await post("/api/assistant/turns", assistantInput({ instruction: "请查看表结构", datasourceIds: [sourceId] }))
    for (const result of [probe, descriptions, assistant]) {
        assert.equal(result.statusCode, 429, result.body)
        assert.equal(result.json().code, exhausted.reason)
        assert.doesNotMatch(result.body, /private-row|temporary-test-key|model\.test|请查看表结构/)
    }
    assert.equal(assistant.json().retryable, false)
    const trace = await app.inject({ method: "GET", url: "/api/assistant/traces/" + assistant.json().traceId, headers })
    assert.equal(trace.statusCode, 200)
    assert.equal(trace.json().failure, "budget")
    assert.equal(trace.json().calls, 0)
    assert.equal(trace.json().bytes, 0)
    assert.equal(network.mock.callCount(), 0)
    assert.equal(storage.db.prepare("SELECT sum(denied) FROM ai_daily_usage").pluck().get(), 3)
})
