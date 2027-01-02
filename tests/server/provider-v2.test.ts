import { strict as assert } from "node:assert"
import { test } from "node:test"
import { asSchema } from "ai"
import { z } from "zod"
import { ConfiguredWorkspaceModel, descriptionGenerator, dictionaryGenerator, testAiConnection } from "../../server/ai/provider.js"
import { modelAttempt, modelDecision } from "../../server/ai/model-decision.js"
import { rejectionFeedback, type Feedback } from "../../server/ai/validation-feedback.js"
import { planningTools } from "../../server/ai/tools/planning.js"
import { protectSubmission } from "../../server/ai/turn-privacy.js"
import type { Turn } from "../../server/ai/turn-state.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"

const config = { baseUrl: "https://mock.invalid", apiKey: "private-key", model: "test" }
const signal = new AbortController().signal
const options = {
    signal, beforeSend() {}, maxOutputTokens: 511,
    tools: { check: { description: "检查", inputSchema: z.strictObject({ title: z.string().max(80) }) } },
}

test("every finish protocol distinguishes absent dependencies from an explicit clear, including summaries", async () => {
    for (const protocol of ["native", "catalog", "structured"] as const) {
        for (const finishMode of ["normal", "summary"] as const) {
            for (const allowProgress of [true, false]) {
                const tools = finishMode === "normal" ? options.tools : {}
                const decision = await modelDecision({ allowProgress: !allowProgress }, {
                    tools, finishMode, allowProgress, allowFinish: true,
                }, protocol)
                const input = protocol === "native" ? decision.tools.finish_turn!.inputSchema : decision.inputSchema!
                const schema = JSON.parse(JSON.stringify(await asSchema(input).jsonSchema))
                const progress = schema.properties.taskProgress
                assert.equal(!!progress, allowProgress)
                const blocks = finishMode === "normal" ? [{ kind: "text", text: "建议", refs: [] }] : [{ kind: "draft", ref: "d" }]
                const submit = (item: object) => {
                    const payload = { blocks, taskProgress: { items: [{ id: "b", status: "pending", ...item }] } }
                    const step = { kind: "finish", ...payload }
                    if (protocol === "native") return decision.calls([{ toolName: "finish_turn", input: payload }])
                    return protocol === "structured" ? decision.structured(step)
                        : decision.calls([{ toolName: "assistant_step", input: step }])
                }
                if (!allowProgress) {
                    assert.throws(() => submit({}))
                    continue
                }
                const shape = progress.properties.items.items
                assert.equal(shape.properties.dependsOn.type, "array")
                assert.ok(!shape.required.includes("dependsOn") && !shape.required.includes("requirement"))
                for (const dependencies of [{}, { dependsOn: [] }, { dependsOn: ["a"] }]) {
                    const step = submit(dependencies)
                    assert.ok(step.kind === "finish" && "taskProgress" in step)
                    assert.deepEqual(step.taskProgress, { items: [{ id: "b", status: "pending", ...dependencies }] })
                }
            }
        }
    }
})

test("malformed field inspection calls preserve private history protection on every protocol", async () => {
    for (const protocol of ["native", "catalog", "structured"] as const) {
        for (const correction of [true, false]) {
            const turn = { inspections: { creation: true } } as Turn
            const tool = "inspect_field"
            const decision = await modelDecision({}, {
                tools: { [tool]: options.tools.check },
                onRejectedSubmission: raw => protectSubmission(turn, raw),
            }, protocol)
            const args = { targetRef: "private-target", ...(correction && { correction: { scope: "workspace" } }) }
            const payload = JSON.stringify(args).slice(0, -1)
            assert.throws(() => {
                if (protocol === "native") return decision.calls([{ toolName: tool, input: payload }])
                if (protocol === "structured") return decision.structured({ kind: "call", tool, argsJson: payload })
                return decision.calls([{ toolName: "assistant_step", input: { kind: "call", tool, args: payload } }])
            }, error => {
                assert.doesNotMatch(JSON.stringify(rejectionFeedback(error)), /private-/)
                return true
            })
            if (correction) assert.ok(turn.privateContext)
        }
    }
    const turn = { inspections: { creation: true } } as Turn
    const failed = await modelDecision({}, {
        tools: { inspect_field: options.tools.check },
        onRejectedSubmission: raw => protectSubmission(turn, raw),
    }, "structured")
    assert.throws(() => failed.structured({ kind: "call", tool: "inspect_field", argsJson: "{private-incomplete" }),
        error => rejectionFeedback(error)?.[0]?.code === "invalid_json")
    assert.equal(turn.privateContext, true)
})

function anthropic(output: unknown) {
    return {
        id: "msg", type: "message", role: "assistant", model: "test", stop_reason: "end_turn", stop_sequence: null,
        content: [{ type: "text", text: JSON.stringify(output) }], usage: { input_tokens: 27, output_tokens: 6 },
    }
}

async function rejected(request: Promise<unknown>): Promise<Feedback[]> {
    try {
        await request
    } catch (error) {
        const issues = rejectionFeedback(error)
        assert.ok(issues?.length)
        assert.doesNotMatch(JSON.stringify(issues), /private-/)
        return issues
    }
    assert.fail("expected rejection")
}

for (const provider of ["custom", "anthropic", "openai", "deepseek"] as const) {
    test(provider + " projects parallel guidance only for enabled read batches and keeps summaries free of tools", async t => {
        const model = new ConfiguredWorkspaceModel({ ...config, provider })
        const requests: string[] = []
        t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
            requests.push(String(init.body))
            return Response.json({ error: { message: "private-error" } }, { status: 429 })
        })
        const context = { instruction: "做个工作台", surface: "edit", targetCatalog: {} }
        const reading = { describe_dataset: options.tools.check, validate_query: options.tools.check, propose_workspace: options.tools.check }
        for (const [tools, allowBatch, finishMode] of [
            [reading, true, "normal"], [reading, false, "normal"], [{}, true, "normal"], [{}, false, "summary"],
        ] as const) {
            await assert.rejects(model.request(context, { ...options, tools, allowBatch, finishMode }), { reason: "ai_rate_limited" })
        }
        assert.equal(requests.length, 4)
        const native = provider === "openai" || provider === "deepseek"
        for (const [i, raw] of requests.entries()) {
            const body = JSON.parse(raw)
            const enabled = native && i === 0
            assert.equal(body.parallel_tool_calls, provider === "openai" ? enabled : undefined)
            assert.equal(raw.includes("【可并行读取】"), enabled)
            assert.equal(raw.includes("【仅 SELECT/WITH 可并行预检】"), enabled)
            assert.doesNotMatch(raw, /同批声明须一致|review_delivery|componentGroup/)
            assert.equal(raw.includes("本步只总结"), i === 3)
            assert.doesNotMatch(raw, /inspect_field|未提供的能力|inspect_proposal/)
            if (i < 2) assert.match(raw, /propose_workspace/)
            else assert.doesNotMatch(raw, /propose_workspace|ORDER BY|delivery\.goal|stage\.groups/)
        }
        assert.ok(Buffer.byteLength(requests[2]!) < Buffer.byteLength(requests[0]!))
    })

    test("F04/F08 " + provider + " sends only the selected adapter's options and never retries a failed call", async t => {
        // Even an identical model alias must not grant another provider's capabilities.
        const service = { ...config, provider, model: "deepseek-flash" }
        const requests: string[] = []
        t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
            requests.push(String(init.body))
            return Response.json({ error: { message: "private-error" } }, { status: 429 })
        })
        const model = new ConfiguredWorkspaceModel(service)
        const rejected = { reason: "ai_rate_limited" }
        await assert.rejects(testAiConnection(service, signal), rejected)
        await assert.rejects(model.request({ purpose: "connection_test" }, options), rejected)
        await assert.rejects(model.request({ purpose: "fill_dictionary" }, { ...options, allowFinish: false, maxOutputTokens: 3001 }), rejected)
        await assert.rejects(descriptionGenerator(service)([{ index: 1, table: "t" }], signal, options.beforeSend), rejected)
        await assert.rejects(dictionaryGenerator(service)({
            table: "t", field: "f", usedColors: [], businessRole: "类别", values: [{ index: 1, value: "input" }],
        }, signal, options.beforeSend, undefined, { maxOutputTokens: 97 }), rejected)
        assert.equal(requests.length, 5)
        const limits = [provider === "custom" ? 256 : 2048, 511, 3001, 8192, 97]
        for (const [i, raw] of requests.entries()) {
            const body = JSON.parse(raw)
            assert.equal(body.model, service.model)
            assert.equal(body.max_tokens ?? body.max_completion_tokens, limits[i])
            assert.deepEqual(body.thinking, provider === "deepseek" ? { type: "disabled" } : undefined)
            assert.equal(body.temperature, provider === "deepseek" && i > 0 ? 0 : undefined)
            assert.equal(body.parallel_tool_calls, provider === "openai" && i > 0 ? false : undefined)
            assert.equal(body.reasoning_effort, undefined)
            if (provider === "custom") {
                assert.equal(body.response_format, undefined)
                assert.equal(body.tool_choice.function.name, [
                    "confirm_model_connection", "assistant_step", "assistant_step", "fill_descriptions", "fill_dictionary",
                ][i])
            }
        }
    })

    test(provider + " keeps raw arguments and enforces the same delivery contract and output reservation", async t => {
        const model = new ConfiguredWorkspaceModel({ ...config, provider })
        const question = { kind: "question", text: "确认范围？" }
        const questionReply = (blocks: object[]) => {
            const step = { kind: "finish", blocks }
            return provider === "anthropic" ? anthropic(step) : provider === "custom"
                ? chatToolReply(step, "assistant_step") : chatToolReply({ blocks }, "finish_turn")
        }
        const summary = [{ kind: "draft", ref: "r1" }, question]
        const args = { title: "private-".repeat(20), extra: true }
        const call = { kind: "call", tool: "check", args }
        const replies = [
            provider === "anthropic" ? anthropic({ kind: "call", tool: "check", argsJson: JSON.stringify(args) })
                : provider === "custom" ? chatToolReply(call, "assistant_step") : chatToolReply(args, "check"),
            questionReply([{ ...question, text: "private-".repeat(50) }]),
            questionReply([question, question]), questionReply(summary), questionReply(summary),
        ]
        const requests: string[] = []
        t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
            requests.push(String(init.body))
            return Response.json(replies.shift())
        })
        const request = async (delivery = false) => model.request({ instruction: "做个表" }, {
            ...options, ...(delivery && { finishMode: "summary" as const, tools: {} }),
            onDispatch(bytes, sizes) {
                assert.ok(sizes?.toolBytes && sizes.contextBytes && sizes.systemBytes)
                assert.ok(bytes >= sizes.toolBytes + sizes.contextBytes + sizes.systemBytes)
            },
        })
        assert.deepEqual(await request(), call)
        const issues = await rejected(request())
        assert.partialDeepStrictEqual(issues[0], {
            code: "too_big", path: ["blocks", 0, "text"], stage: "contract", tool: "finish_turn", constraint: { maximum: 320 },
        })
        const repeated = await rejected(request())
        assert.deepEqual(repeated[0]?.path, ["blocks", 1, "kind"])
        assert.match(repeated[0]!.reason, /question/)
        const premature = await rejected(request())
        assert.deepEqual(premature[0]?.path.slice(0, 2), ["blocks", 0])
        assert.deepEqual(await request(true), { kind: "finish", blocks: [summary[0], { ...question, options: [] }] })
        assert.equal(requests.length, 5)
        for (const raw of requests) {
            assert.doesNotMatch(raw, /private-/)
            const body = JSON.parse(raw)
            assert.equal(body.max_tokens ?? body.max_completion_tokens, 511)
        }
        assert.doesNotMatch(requests[0]!, /"draft"/)
        assert.match(requests.at(-1)!, /draft/)
    })
}

test("a malformed encoded object and an unavailable batch item carry safe field and position diagnostics", async t => {
    const batch = chatToolReply({ title: "test" }, "check")
    const calls = batch.choices[0]!.message.tool_calls
    calls.push({ ...calls[0]!, id: "second", function: { name: "private-unknown", arguments: "{}" } })
    const responses = [anthropic({ kind: "call", tool: "check", argsJson: "{private-input" }), batch]
    t.mock.method(globalThis, "fetch", async () => Response.json(responses.shift()))
    const structured = new ConfiguredWorkspaceModel({ ...config, provider: "anthropic" })
    const native = new ConfiguredWorkspaceModel({ ...config, provider: "deepseek" })
    const [args] = await rejected(structured.request({}, options))
    assert.deepEqual(args?.path, ["argsJson"])
    const [tool] = await rejected(native.request({}, options))
    assert.partialDeepStrictEqual(tool, { code: "unavailable_tool", callIndex: 1, path: ["tool"] })
})

test("equal envelope failures preserve distinct decoded attempts without retaining raw messages or call ids", async () => {
    const transport = await modelDecision({}, { ...options, allowFinish: true }, "native")
    function attempt(text: string) {
        try {
            transport.calls([{ toolName: "finish_turn", input: { blocks: [{ kind: "question", text }] } }])
            assert.fail("expected invalid block")
        } catch (error) {
            const key = modelAttempt(error)
            assert.match(key!, /^[0-9a-f]{64}$/)
            assert.doesNotMatch(JSON.stringify({ error, issues: rejectionFeedback(error) }), /private-/)
            return key
        }
    }
    const first = "private-A".repeat(40)
    assert.equal(attempt(first), attempt(first))
    assert.notEqual(attempt(first), attempt("private-B".repeat(40)))
    assert.equal(modelAttempt(new Error("private-message")), undefined)
})

test("a dedicated channel never advertises finish and exposes the source-only repair contract", async t => {
    const requests: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        requests.push(String(init.body))
        return Response.json(chatToolReply({ blocks: [{ kind: "text", text: "private-output" }] }, "finish_turn"))
    })
    const model = new ConfiguredWorkspaceModel({ ...config, provider: "deepseek" })
    for (const task of ["source", "repairSource"] as const) {
        const [issue] = await rejected(model.request({}, { ...options, tools: planningTools(task), allowFinish: false }))
        assert.equal(issue?.code, "unavailable_finish")
        const tools = JSON.parse(requests.at(-1)!).tools
        assert.equal(tools.length, 1)
        const { name, parameters } = tools[0].function
        assert.equal(name, "write_transform")
        assert.ok(parameters.properties.source)
        assert.equal("question" in parameters.properties, false)
        assert.equal("blocked" in parameters.properties, task === "source")
        if (task === "repairSource") assert.deepEqual(parameters.required, ["source"])
    }
})
