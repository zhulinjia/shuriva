import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { modelDecision } from "../../server/ai/model-decision.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { assistantInput, assertDraft, fixturePrepareRead, fixtureSchema, turnOptions, proposalDocument } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const list = { toolName: "list_datasets", input: {} }
const inspect = { toolName: "describe_dataset", input: { sourceId, tableName: "example" } }
const help = { toolName: "list_workspace_capabilities", input: {} }
const candidate = {
    version: 3, title: "核对",
    queries: [{ id: "q", datasourceId: sourceId, sql: "SELECT id FROM example" }],
    components: [{ id: "list", queryId: "q", type: "table", title: "明细" }],
}
const submit = { toolName: "propose_workspace", input: { create: proposalDocument(candidate) } }
const rejected = { toolName: "propose_workspace", input: { create: proposalDocument({ ...candidate, title: "private-title" }) } }
const mutation = { toolName: "validate_query", input: { sourceId, sql: "UPDATE example SET id=72133 WHERE id=82214" } }
const explanation = { kind: "explanation", text: "我把读取和修改放在了同一批请求里，整批都没执行。我可以先核实结构，再单独提交修改。" }

type Prompt = {
    validation?: { code: string; tool?: string; callIndex?: number; reason?: string }[]
    results?: { tool: string; callIndex?: number }[]
    failedCheck?: { code?: string; batch?: object }
    completedChecks?: string[]
    instruction?: string
}
type Batch = { toolName: string; input: object }[]

async function run(batches: Batch[], instruction = "展示明细", toolCalls: number | null = null, totalToolOutputBytes = defaultAssistantLimits.totalToolOutputBytes) {
    const requests: { prompt: Prompt; allowBatch?: boolean; tools: string[]; explanation: boolean }[] = []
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
            requests.push({ prompt: JSON.parse(decision.prompt), allowBatch: options.allowBatch,
                tools: Object.keys(decision.tools), explanation: explaining })
            if (explaining) return decision.calls([{ toolName: "finish_turn", input: { blocks: [explanation] } }])
            const calls = batches.shift()
            assert.ok(calls, "unexpected extra decision")
            return decision.calls(calls)
        },
    }), { limits: { ...defaultAssistantLimits, toolCalls, totalToolOutputBytes } })
    const input = assistantInput({ instruction, datasourceIds: [sourceId] })
    const blocks = await assistant.turn(input, {
        ...turnOptions, onToolEvent(event) { executed.push(event.tool) }, record(event) { events.push(event) },
    })
    assert.doesNotMatch(JSON.stringify({ requests, events, blocks }), /private-title|private-tool|UPDATE example|72133|82214/)
    return { requests, executed, prepared, blocks }
}

test("C12 a batch reserves only uncached calls before a first read can commit", async () => {
    const finish = [{ toolName: "finish_turn", input: { blocks: [explanation] } }]
    const rejected = await run([[list, inspect], finish], "展示明细", 1)
    assert.deepEqual(rejected.executed, [])
    assert.equal(rejected.requests[1]?.prompt.validation?.[0]?.code, "too_big")
    for (const bytes of [200, 300, 400, 500]) {
        const over = await run([[list, inspect], finish], "展示明细", 3, bytes)
        assert.deepEqual(over.executed, [])
        assert.equal(over.requests[1]?.prompt.validation?.[0]?.code, "too_big")
    }
    assert.deepEqual((await run([[list, inspect], finish], "展示明细", 3, 600)).executed,
        ["list_datasets", "describe_dataset"])
    const cached = await run([[list], [list, inspect], finish], "展示明细", 2)
    assert.deepEqual(cached.executed, ["list_datasets", "describe_dataset"])
    assert.deepEqual((await run([[list, list], finish], "展示明细", 1)).executed, ["list_datasets"])
})

test("C11–12 metadata reads in either order lead to the same validated draft", async () => {
    for (const reads of [[inspect], [list, inspect], [inspect, list]]) {
        const result = await run([reads, [submit]])
        assert.equal(assertDraft(result.blocks).title, candidate.title)
        assert.deepEqual(result.executed, [...reads.map(item => item.toolName), submit.toolName])
        assert.deepEqual(result.prepared, [candidate.queries[0]!.sql])
    }
})

test("native parallel metadata survives an atomic mixed-batch rejection and a single corrected submission", async () => {
    const result = await run([[list, inspect], [help, rejected, mutation], [submit]])
    assert.deepEqual(result.executed, [list.toolName, inspect.toolName, submit.toolName])
    assert.deepEqual(result.prepared, [candidate.queries[0]!.sql])
    assert.equal(assertDraft(result.blocks).title, candidate.title)
    const [first, before, correction] = result.requests
    assert.equal(first?.allowBatch, true)
    assert.equal(before?.allowBatch, true)
    assert.deepEqual(correction?.prompt.results, before?.prompt.results)
    assert.partialDeepStrictEqual(correction?.prompt.validation?.[0],
        { code: "metadata_only", tool: rejected.toolName, callIndex: 1 })
    assert.equal(correction?.allowBatch, false)
})

test("a rejected public batch permits immediate regrouping without committing any read", async () => {
    const result = await run([[list, inspect, rejected], [list, inspect], [submit]])
    assert.deepEqual(result.executed, [list.toolName, inspect.toolName, submit.toolName])
    assert.equal(assertDraft(result.blocks).title, candidate.title)
    assert.equal(result.requests[0]?.allowBatch, true)
    assert.equal(result.requests[1]?.allowBatch, true)
    assert.partialDeepStrictEqual(result.requests[1]?.prompt.validation?.[0],
        { code: "metadata_only", tool: rejected.toolName, callIndex: 2 })
    assert.deepEqual(result.requests[1]?.prompt.results, [])
    assert.equal(result.requests[2]?.prompt.results?.length, 2)
})

const preflight = (sql: string) => ({ toolName: "validate_query", input: { sourceId, sql } })
const detail = preflight(candidate.queries[0]!.sql)
const total = preflight("SELECT COUNT(*) AS n FROM example")

test("preflights share a model decision with independent reads, retaining original indices and exact reuse", async () => {
    const result = await run([[inspect], [detail, help, total, detail], [total, detail], [submit]], undefined, 5)
    assertDraft(result.blocks)
    assert.deepEqual(result.executed, [inspect.toolName, help.toolName, detail.toolName, total.toolName, submit.toolName])
    assert.deepEqual(result.prepared, [detail.input.sql, total.input.sql, detail.input.sql])
    assert.deepEqual(result.requests[2]?.prompt.results?.filter(r => r.tool === detail.toolName).map(r => r.callIndex), [0, 2])
})

test("batched queries cannot borrow evidence from a sibling or prepare statements before the whole batch is checked", async () => {
    const badSort = preflight("SELECT COUNT(*) AS n FROM example ORDER BY n DESC, id DESC")
    const badPosition = preflight("SELECT id FROM example ORDER BY 2")
    const result = await run([[inspect, detail], [inspect], [badSort, help, detail, badPosition], [total, detail], [submit]])
    assertDraft(result.blocks)
    assert.deepEqual(result.requests[1]?.prompt.results, [])
    assert.deepEqual(result.executed, [inspect.toolName, total.toolName, detail.toolName, submit.toolName])
    const issues = result.requests[3]?.prompt.validation
    assert.deepEqual(issues?.map(v => v.callIndex), [0, 3])
    assert.match(issues![0]!.reason!, /ORDER BY 第 2 项.*前 1 项已匹配/)
    assert.match(issues![1]!.reason!, /ORDER BY 第 1 项/)
    assert.deepEqual(result.prepared, [total.input.sql, detail.input.sql, detail.input.sql])
})

test("a missing dataset cannot commit earlier members, declarations or schema evidence", async () => {
    const absent = { ...inspect, input: { ...inspect.input, tableName: "absent" } }
    const result = await run([[inspect, absent], [inspect], [submit]])
    assertDraft(result.blocks)
    assert.deepEqual(result.executed, [inspect.toolName, submit.toolName])
    assert.deepEqual(result.requests[1]?.prompt.results, [])
    assert.equal(result.requests[1]?.prompt.validation?.[0]?.callIndex, 1)
})

test("unrelated reads do not reset repeated SQL batch failures", async () => {
    const bad = preflight("SELECT id FROM example ORDER BY 2")
    const attempts = Array.from({ length: 12 }, (_, cursor) => [bad, { ...list, input: { cursor } }])
    const result = await run([[inspect], ...attempts])
    assert.deepEqual(result.executed, [inspect.toolName])
    assert.deepEqual(result.prepared, [])
    assert.ok(result.requests.length < attempts.length)
    assert.ok(result.requests.at(-1)?.explanation, JSON.stringify(result.blocks))
})

test("B06 one corrected read reopens parallel metadata without executing a rejected mixed batch", async () => {
    const result = await run([[help, mutation], [list], [help, inspect], [submit]])
    assert.deepEqual(result.requests.map(r => r.allowBatch).slice(0, 3), [true, false, true])
    assert.deepEqual(result.executed, [list.toolName, help.toolName, inspect.toolName, submit.toolName])
    assert.deepEqual(result.prepared, [candidate.queries[0]!.sql])
    assert.equal(assertDraft(result.blocks).title, candidate.title)
})

test("an unregistered native name cannot leak through batch diagnostics or start a metadata read", async () => {
    const unknown = { toolName: "private-tool", input: { title: "private-title" } }
    const result = await run([[inspect], [list, unknown], [submit]])
    assert.deepEqual(result.executed, [inspect.toolName, submit.toolName])
    assert.equal(assertDraft(result.blocks).title, candidate.title)
    assert.partialDeepStrictEqual(result.requests[2]?.prompt.validation?.[0],
        { code: "metadata_only", tool: "unknown_tool", callIndex: 1 })
})

test("C25 different invalid batches remain correctable without executing any member", async () => {
    for (const prefix of [[], Array.from({ length: 12 }, () => list)]) {
        const result = await run([[...prefix, inspect, rejected], [...prefix, help, list], [...prefix, inspect, list], [inspect], [submit]])
        assert.deepEqual(result.executed, [...(prefix.length ? [list, help] : [help, list]).map(c => c.toolName), inspect.toolName, submit.toolName])
        assert.equal(result.requests.length, 5)
        assertDraft(result.blocks)
    }
})

test("C28 varying rejected arguments cannot postpone an isolated explanation with only safe batch facts", async () => {
    const attempts = defaultAssistantLimits.stallLimit + 1
    const batches = Array.from({ length: attempts + 1 }, (_, index) => [
        inspect, mutation,
        { toolName: rejected.toolName, input: { create: proposalDocument({ ...candidate, title: "private-title-" + index }) } },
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
