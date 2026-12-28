import { strict as assert } from "node:assert"
import { test } from "node:test"
import { z } from "zod"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { modelAttempt, modelDecision } from "../../server/ai/model-decision.js"
import { rejectionFeedback, type Feedback } from "../../server/ai/validation-feedback.js"
import { planningTools } from "../../server/ai/tools/planning.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"

const config = { baseUrl: "https://mock.invalid", apiKey: "private-key", model: "test" }
const signal = new AbortController().signal
const options = {
    signal, beforeSend() {}, maxOutputTokens: 511,
    tools: { check: { description: "检查", inputSchema: z.strictObject({ title: z.string().max(80) }) } },
}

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
        assert.equal("question" in parameters.properties, task === "source")
        if (task === "repairSource") assert.deepEqual(parameters.required, ["source"])
    }
})
