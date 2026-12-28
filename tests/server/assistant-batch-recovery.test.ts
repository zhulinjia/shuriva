import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { modelDecision } from "../../server/ai/model-decision.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { assistantInput, assertDraft, fixturePrepareRead, fixtureSchema, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const delivery = { goal: "create", requirements: [{ id: "a", requirement: "展示明细" }] }
const list = { toolName: "list_datasets", input: {} }
const inspect = { toolName: "describe_dataset", input: { sourceId, tableName: "example" } }
const help = { toolName: "list_workspace_capabilities", input: {} }
const candidate = {
    version: 2, title: "核对",
    queries: [{ id: "q", datasourceId: sourceId, sql: "SELECT id FROM example" }],
    components: [{ id: "list", queryId: "q", type: "table", title: "明细" }],
}
const submit = { toolName: "propose_workspace", input: { mode: "create", candidate } }
const rejected = { toolName: "propose_workspace", input: { mode: "create", candidate: { ...candidate, title: "private-title" } } }
const mutation = { toolName: "validate_query", input: { sourceId, sql: "UPDATE example SET id=72133 WHERE id=82214" } }
const explanation = { kind: "explanation", text: "我把读取和修改放在了同一批请求里，整批都没执行。我可以先核实结构，再单独提交修改。" }

type Prompt = {
    validation?: { code: string; tool?: string; callIndex?: number }[]
    results?: { tool: string }[]
    failedCheck?: { code?: string; batch?: object }
    completedChecks?: string[]
    instruction?: string
}
type Batch = { toolName: string; input: object }[]

async function run(batches: Batch[], instruction = "展示明细") {
    const requests: { prompt: Prompt; allowBatch?: boolean; declareDelivery?: boolean; tools: string[]; explanation: boolean }[] = []
    const events: unknown[] = []
    const executed: string[] = []
    const prepared: string[] = []
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "示例", engine: "sqlite" }),
        describe: async () => fixtureSchema({ warnings: [], tables: [{ name: "example", columns: [{ name: "id", type: "INTEGER" }] }] }),
        isScopeCurrent: () => true,
        prepareRead: async query => {
            prepared.push(query.sql!)
            return fixturePrepareRead(query)
        },
    }, () => ({
        async request(context, options) {
            const decision = await modelDecision(context, options, "native")
            options.beforeSend(Buffer.byteLength(decision.prompt))
            const explaining = options.finishMode === "explanation"
            requests.push({ prompt: JSON.parse(decision.prompt), allowBatch: options.allowBatch, declareDelivery: options.declareDelivery,
                tools: Object.keys(decision.tools), explanation: explaining })
            if (explaining) return decision.calls([{ toolName: "finish_turn", input: { blocks: [explanation] } }])
            const calls = batches.shift()
            assert.ok(calls, "unexpected extra decision")
            return decision.calls(calls.map(({ toolName, input }) => ({
                toolName, input: options.declareDelivery ? { ...input, delivery } : input,
            })))
        },
    }))
    const input = assistantInput({ instruction, datasourceIds: [sourceId] })
    const blocks = await assistant.turn(input, {
        ...turnOptions, onToolEvent(event) { executed.push(event.tool) }, record(event) { events.push(event) },
    })
    assert.doesNotMatch(JSON.stringify({ requests, events, blocks }), /private-title|private-tool|UPDATE example|72133|82214/)
    return { requests, executed, prepared, blocks }
}

test("native parallel metadata survives an atomic mixed-batch rejection and a single corrected submission", async () => {
    const result = await run([[list, inspect], [help, rejected, mutation], [submit]])
    assert.deepEqual(result.executed, [list.toolName, inspect.toolName, submit.toolName])
    assert.deepEqual(result.prepared, [candidate.queries[0]!.sql])
    assert.equal(assertDraft(result.blocks).title, candidate.title)
    const [first, before, correction] = result.requests
    assert.equal(first?.allowBatch, true)
    assert.equal(before?.allowBatch, true)
    assert.equal(correction?.declareDelivery, false)
    assert.deepEqual(correction?.prompt.results, before?.prompt.results)
    assert.partialDeepStrictEqual(correction?.prompt.validation?.[0],
        { code: "metadata_only", tool: rejected.toolName, callIndex: 1 })
    assert.equal(correction?.allowBatch, false)
})

test("the correction after a mixed opening batch cannot run another batch even if all new calls are metadata", async () => {
    const result = await run([[list, inspect, rejected], [list, inspect], [inspect], [submit]])
    assert.deepEqual(result.executed, [inspect.toolName, submit.toolName])
    assert.equal(assertDraft(result.blocks).title, candidate.title)
    assert.equal(result.requests[0]?.allowBatch, true)
    assert.equal(result.requests[1]?.allowBatch, false)
    assert.equal(result.requests[1]?.declareDelivery, true)
    assert.equal(result.requests[2]?.declareDelivery, true)
    assert.partialDeepStrictEqual(result.requests[1]?.prompt.validation?.[0],
        { code: "metadata_only", tool: rejected.toolName, callIndex: 2 })
    assert.deepEqual(result.requests[1]?.prompt.results, [])
    assert.deepEqual(result.requests[2]?.prompt.results, [])
})

test("an unregistered native name cannot leak through batch diagnostics or start a metadata read", async () => {
    const unknown = { toolName: "private-tool", input: { title: "private-title" } }
    const result = await run([[inspect], [list, unknown], [submit]])
    assert.deepEqual(result.executed, [inspect.toolName, submit.toolName])
    assert.equal(assertDraft(result.blocks).title, candidate.title)
    assert.partialDeepStrictEqual(result.requests[2]?.prompt.validation?.[0],
        { code: "metadata_only", tool: "unknown_tool", callIndex: 1 })
})

test("varying rejected arguments cannot postpone an isolated explanation with only safe batch facts", async () => {
    const attempts = defaultAssistantLimits.stallLimit + 1
    const batches = Array.from({ length: attempts + 1 }, (_, index) => [
        inspect, mutation,
        { toolName: rejected.toolName, input: { mode: "create", candidate: { ...candidate, title: "private-title-" + index } } },
    ])
    const instruction = "private-write-request"
    const result = await run(batches, instruction)
    assert.deepEqual(result.executed, [])
    assert.deepEqual(result.prepared, [])
    const final = result.requests.at(-1)
    assert.ok(final?.explanation)
    assert.deepEqual(final.tools, ["finish_turn"])
    assert.equal(final.allowBatch, false)
    assert.equal(final.prompt.instruction, undefined)
    assert.deepEqual(final.prompt.completedChecks, [])
    assert.equal(final.prompt.failedCheck?.code, "metadata_only")
    assert.partialDeepStrictEqual(final.prompt.failedCheck.batch, {
        tools: [inspect.toolName, mutation.toolName, rejected.toolName], count: 3, mode: "single",
        firstInvalid: 1, executed: false, attempts: result.requests.length - 1,
    })
    assert.doesNotMatch(JSON.stringify(final.prompt), /private-write-request|queries|candidate|SELECT id|results|validation/)
    assert.ok(result.requests.length >= 3 && result.requests.length - 1 <= attempts)
    for (const retry of result.requests.slice(1, -1)) {
        assert.equal(retry.allowBatch, false)
        assert.partialDeepStrictEqual(retry.prompt.validation?.[0],
            { code: "metadata_only", tool: mutation.toolName, callIndex: 1 })
    }
    assert.partialDeepStrictEqual(result.blocks[0], { kind: "text", modelText: true, text: explanation.text })
})
