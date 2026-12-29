import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import type { TraceEvent } from "../../shared/schemas/assistant-trace.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { metadataRead, TurnReads } from "../../server/ai/turn-reads.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const tables = ["orders", "users"].map(name => ({ name, kind: "table" as const, columns: [
    { name: "id", type: "INTEGER" }, { name: "status", type: "TEXT" }, { name: "created_at", type: "DATETIME" },
] }))
const describe = (tableName: string) => toolCall("describe_dataset", { tableName })
const batch = (...calls: object[]) => ({ kind: "metadata", calls })
const query = (column = "id", title = "订单") =>
    toolCall("propose_sql", { destination: "query", sql: "SELECT " + column + " FROM orders", title })
const inspect = describe("orders")
const help = (contract: string) => toolCall("list_workspace_capabilities", { contract })

type Prompt = {
    results: { ref: string; tool: string; data: unknown }[]
    validation?: { tool?: string; code: string; reason: string }[]
    reusedReads?: { tool: string; ref?: string; detail: string; callIndex?: number }[]
    instructionOnReuse?: string
}

async function simulate(steps: object[], stallLimit = 2) {
    const events: TraceEvent[] = []
    const prompts: Prompt[] = []
    const summaries: unknown[] = []
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "测试", engine: "sqlite" }),
        describe: async () => fixtureSchema({ tables, warnings: [] }),
        isScopeCurrent: () => true,
        prepareRead: fixturePrepareRead,
    }, () => ({
        async request(raw, options) {
            if (options.finishMode === "explanation") {
                assert.deepEqual(options.tools, {})
                assert.equal(summaries.length, 0)
                summaries.push(raw)
                return { kind: "finish", blocks: [] }
            }
            prompts.push(raw as Prompt)
            assert.ok(steps.length, "unexpected model request")
            return steps.shift()
        },
    }), { limits: { ...defaultAssistantLimits, stallLimit } })
    let report: unknown
    const blocks = await assistant.turn(assistantInput({ instruction: "按天查看订单", datasourceIds: [id] }),
        { ...turnOptions, onFeedback(value) { report = value.taskProgress }, record: event => events.push(event) })
    const decisions = events.filter(e => e.kind === "decision")
    const tools = events.filter(e => e.kind === "tool").map(e => e.tool)
    return { blocks, prompts, summaries, decisions, tools, report }
}

test("one duplicate batch consumes one stall and a mixed batch keeps each reused reference", async () => {
    const both = batch(inspect, describe("users"))
    const { prompts, blocks, tools } = await simulate([inspect, both, both, query()])
    assert.partialDeepStrictEqual(prompts[2]?.reusedReads, [{ ref: "r1", tool: "describe_dataset" }])
    assert.deepEqual(prompts[3]?.reusedReads?.map(item => item.ref), ["r1", "r3"])
    assert.equal(blocks[0]?.kind, "sql")
    assert.equal(tools.length, 3)
    const stop = await simulate([both, both, both])
    assert.equal(stop.prompts.length, 3)
    assert.partialDeepStrictEqual(stop.summaries, [{ readSummary: { executed: 2, cached: 4, recalled: 0 } }])
    const notice = stop.blocks.at(-1)
    assert.ok(notice?.kind === "question" && notice.blocked === "repeat_read")
    assert.equal(stop.decisions.filter(e => e.reason === "repeat_read" && e.batchSize === 2).length, 2)
})

test("C26 a repeat warning still permits a direct submission without another data read", async () => {
    const trial = await simulate([inspect, inspect, query()])
    assert.deepEqual(trial.tools, ["describe_dataset", "propose_sql"])
    assert.equal(trial.blocks[0]?.kind, "sql")
    assert.partialDeepStrictEqual(trial.prompts.at(-1), { progress: { repeatWouldStop: true } })
    assert.equal(trial.summaries.length, 0)
})

test("C28 a tool accepting an unproven candidate cannot keep resetting the correction limit", async () => {
    const delivery = { goal: "create", requirements: [{ id: "x", requirement: "筛选" }] }
    const submit = toolCall("propose_workspace", { mode: "create",
        targets: [{ taskId: "x", kind: "control", field: "id", componentId: "list", operator: "eq", scope: "component" }],
        candidate: { version: 2, title: "汇总", queries: [{ id: "q", datasourceId: id, sql: "SELECT id FROM orders" }],
            components: [{ id: "list", queryId: "q", type: "table", title: "汇总" }] } })
    const trial = await simulate([toolCall("describe_dataset", { tableName: "orders", delivery }), submit, submit, submit])
    assert.ok(trial.prompts.length <= 4)
    assert.equal(trial.prompts[2]?.validation?.[0]?.code, "review_incomplete")
    assert.ok(trial.blocks.some(block => block.kind === "draft"))
    assert.partialDeepStrictEqual(trial.report, { interrupted: true, items: [{ status: "in_progress" }] })
})

test("alternate terms with identical results report equivalence without leaking the search", async () => {
    const search = (search: string) => toolCall("list_datasets", { search })
    const task = await simulate([search("missing_first"), search("missing_second"), search("missing_third")])
    assert.equal(task.prompts[2]?.results.length, 1)
    assert.equal(task.prompts[2]?.reusedReads?.[0]?.detail, "same_result")
    assert.partialDeepStrictEqual(task.summaries, [{ readSummary: { executed: 3, cached: 0,
        stalled: [{ tool: "list_datasets", detail: "same_result", cached: false }] } }])
    assert.ok(task.blocks.some(b => b.kind === "question" && b.blocked === "repeat_read"))
    assert.doesNotMatch(JSON.stringify([task.decisions, task.blocks, task.summaries]), /missing_/)
})

test("an unchanged SQL analysis failure cannot be reset by changing the title or reading help", async () => {
    const bad = query("not_a_column")
    const titles = await simulate([inspect, bad, query("not_a_column", "标题二"), query("not_a_column", "标题三")])
    const docs = await simulate([inspect, bad, help("query"), bad, help("component.table"), bad])
    for (const trial of [titles, docs]) {
        assert.ok(trial.blocks.some(b => b.kind === "question" && b.blocked === "no_progress"))
        assert.ok(trial.decisions.some(d => d.detail === "same_failure" && d.tool === "propose_sql"))
        assert.doesNotMatch(JSON.stringify(trial.decisions), /not_a_column|标题二/)
    }
    assert.equal(docs.tools.filter(t => t === "propose_sql").length, 1)
    assert.equal(docs.decisions.filter(e => e.detail === "same_failure" && e.cached && e.tool === "propose_sql").length, 2)
    const fresh = await simulate([query(), inspect, query()], 1)
    assert.equal(fresh.blocks[0]?.kind, "sql")
    assert.equal(fresh.tools.filter(t => t === "propose_sql").length, 2)
})

test("a corrected lookup clears its warning, while a pending proposal remains the primary diagnostic", async () => {
    const wrong = describe("private_typo")
    const corrected = await simulate([wrong, inspect, inspect, inspect])
    assert.ok(corrected.prompts[1]?.validation?.length)
    assert.equal(corrected.prompts[2]?.validation, undefined)
    const notice = corrected.blocks.at(-1)
    assert.ok(notice?.kind === "question")
    assert.doesNotMatch(notice.text, /tableName|private_typo|接口标识|没有正确指定/)
    const failed = await simulate([inspect, query("invalid_field"), wrong, inspect, inspect])
    assert.ok(failed.prompts[3]?.validation?.some(issue => issue.tool === "describe_dataset"))
    assert.deepEqual(failed.prompts[4]?.validation?.map(issue => issue.tool), ["propose_sql"])
    const question = failed.blocks.at(-1)
    assert.ok(question?.kind === "question")
    assert.match(question.text, /未执行|不符合当前数据源|无法核实查询引用/)
    assert.doesNotMatch(question.text, /private_typo|invalid_field|tableName|接口标识/)
})

test("preflight reuse requests delivery and diagnoses the stall without publishing SQL", async () => {
    const check = toolCall("validate_query", { sql: "SELECT id FROM orders" })
    const equivalent = toolCall("validate_query", { sql: " SELECT id FROM orders  " })
    const { blocks, prompts, decisions, tools } = await simulate([inspect, check, equivalent, check])
    assert.deepEqual(tools, ["describe_dataset", "validate_query"])
    assert.match(prompts[2]!.instructionOnReuse!, /预检.*propose_sql/)
    assert.equal(prompts[3]!.reusedReads?.[0]?.detail, "validated")
    assert.ok(decisions.some(e => e.tool === "validate_query" && e.ref === "r2" && e.reason === "no_progress"))
    assert.doesNotMatch(JSON.stringify([blocks, prompts, decisions]), /SELECT id/)
    const notice = blocks.at(-1)
    assert.ok(notice?.kind === "question" && notice.blocked === "no_progress")
    assert.match(notice.text, /预检|验证|检查/)
})

test("empty pages remain empty when reused and never count as a new result", async () => {
    const empty = toolCall("describe_dataset", { tableName: "orders", cursor: 40 })
    const task = await simulate([inspect, empty, empty])
    assert.equal(task.prompts[2]?.reusedReads?.[0]?.detail, "empty_page")
    assert.equal(task.tools.length, 2)
    assert.partialDeepStrictEqual(task.summaries, [{ readSummary: { executed: 2, cached: 1 } }])
    assert.deepEqual(task.decisions.filter(e => e.detail === "empty_page").map(e => e.cached), [false, true])
    const notice = task.blocks.at(-1)
    assert.ok(notice?.kind === "question" && notice.blocked === "no_progress")
    assert.match(notice.text, /翻页/)
})

test("history lookup cache separates each tool, page and search within one turn", () => {
    const names = ["read_conversation", "search_conversation", "get_previous_attempts", "get_workspace_changes"]
    const reads = new TurnReads()
    for (const [i, name] of names.entries()) {
        const request = metadataRead(name, { search: "ORDER" })
        assert.ok(request)
        assert.equal(reads.find(request), undefined)
        reads.record(request, "r" + i, undefined, { items: [{ cursor: 0 }] })
        assert.equal(reads.find(metadataRead(name, { search: " order ", cursor: 0 }))?.ref, "r" + i)
        assert.equal(reads.find(metadataRead(name, { search: "order", cursor: 1 })), undefined)
        assert.equal(reads.find(metadataRead(name, { search: "refund" })), undefined)
        assert.equal(new TurnReads().find(request), undefined)
        assert.throws(() => metadataRead(name, { cursor: -1 }))
        assert.throws(() => metadataRead(name, { conversationId: randomUUID() }))
    }
})

test("a repeated read leaves a final decision for a diagnosis without another lookup", async () => {
    const finish = { kind: "finish", blocks: [{ kind: "explanation", text: "已查到订单字段，但尚未产生统计结果。" }] }
    const { blocks, prompts, tools } = await simulate([inspect, inspect, finish])
    assert.deepEqual(tools, ["describe_dataset"])
    assert.partialDeepStrictEqual(prompts[2], { progress: { repeatWouldStop: true } })
    assert.match(prompts[2]!.instructionOnReuse!, /explanation/)
    assert.partialDeepStrictEqual(blocks, [{ kind: "text", blocked: "missing_step", modelText: true }])
})

test("fixing an envelope and returning to a successful preflight clears only resolved errors", async () => {
    const check = toolCall("validate_query", { sql: "SELECT id FROM orders" })
    const bad = toolCall("validate_query", { sql: "SELECT missing_field FROM orders" })
    const trial = await simulate([{ kind: "unknown" }, inspect, check, bad, check, query()])
    assert.ok(trial.prompts[1]?.validation?.length)
    assert.equal(trial.prompts[2]?.validation, undefined)
    assert.equal(trial.prompts[4]?.validation?.[0]?.tool, "validate_query")
    assert.equal(trial.prompts[5]?.validation, undefined)
    assert.equal(trial.blocks[0]?.kind, "sql")
})

