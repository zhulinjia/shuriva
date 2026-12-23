import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { assistantInput, assertDraft, turnOptions, toolCall } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const table = "events"
const target = { sourceId, tableName: table }
const before = workspaceDocumentSchema.parse({ version: 2, title: "活动",
    queries: [{ id: "data", datasourceId: sourceId, table, fields: ["code", "state"] }],
    components: [{ id: "list", type: "table", title: "列表", queryId: "data" }],
})
const instruction = "仅统计 state = ready 的记录，按 stamp 统计今天、昨天、最近7天、最近30天"
const filter = { field: "state", operator: "eq", value: "ready" }
const dataset = toolCall("describe_dataset", target)
const query = (args: object) => toolCall("query_dataset", { ...target, ...args })
const ranges = [
    { type: "calendar", unit: "day", offset: 0 }, { type: "calendar", unit: "day", offset: -1 },
    { type: "rolling", unit: "day", count: 7 }, { type: "rolling", unit: "day", count: 30 },
]
const periods = { field: "stamp", ranges }
const complete = query({ mode: "count", periods, filters: [filter] })

function simulate(steps: unknown[], action?: object, text = instruction) {
    const requests: { context: string; tools: string[] }[] = []
    const repairs: string[] = []
    const rejections: string[] = []
    const assistant = new WorkspaceAssistant({
        getPublic: id => ({ id, name: "测试", engine: "sqlite" }), isScopeCurrent: () => true,
        describe: async () => ({
            preferences: emptyDatasourcePreferences(), warnings: [],
            tables: [table, "events_archive", "other"].map(name => ({ name, columns: [
                { name: "code", type: "TEXT", nullable: false }, { name: "state", type: "TEXT", nullable: true },
                { name: "stamp", type: "DATETIME" }, { name: "score", type: "INTEGER" },
            ] })),
        }),
    }, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [Array.isArray(action) ? action.shift() : action] }) },
        async request(context, options) {
            requests.push({ context: JSON.stringify(context), tools: Object.keys(options.tools) })
            return steps.shift()
        },
    }))
    const input = assistantInput({ datasourceIds: [sourceId], current: action ? before : undefined, instruction: text })
    return { requests, repairs, rejections, run: () => assistant.turn(input, {
        ...turnOptions,
        onUsage: usage => repairs.push(usage.repair),
        onDraftRejected: issues => rejections.push(...issues.map(issue => issue.path.join("."))),
    }) }
}

const append = { kind: "add", outputs: ranges.map(() => "count") }
test("one intent compiles to a new document, independent result or append with exactly the submitted windows", async () => {
    for (const action of [undefined, { kind: "other" }, append]) {
        const step = complete
        const task = simulate(action === append ? [step] : [dataset, step], action, instruction)
        const blocks = await task.run()
        const document = assertDraft(blocks)
        const editing = action === append
        assert.ok(blocks[0]?.kind === "draft" && blocks[0].mode === (editing ? "edit" : "create"))
        if (editing) {
            assert.equal(task.requests.length, 1)
            assert.match(task.requests[0]!.context, /"metadata"/)
            assert.doesNotMatch(task.requests[0]!.context, /events_archive/)
            assert.deepEqual(document.components[0], before.components[0])
            assert.deepEqual(document.queries[0], before.queries[0])
        }
        assert.deepEqual(document.queries.at(-1)?.filters, [filter])
        assert.deepEqual(document.components.slice(editing ? 1 : 0).map(c => c.type === "count" && c.period?.range), ranges)
    }
})

test("equivalent searches do not duplicate context or reset the progress limit", async () => {
    const task = simulate(["event", "even", "eve", "ev"].map(search => toolCall("list_datasets", { search })))
    const blocks = await task.run()
    assert.equal(task.requests.length, 3)
    assert.equal(JSON.parse(task.requests[2]!.context).results.length, 1)
    assert.ok(!task.requests[2]!.tools.includes("list_datasets"))
    assert.ok(!blocks.some(block => block.kind === "draft"))
})

test("a grouped read compiles the selected measure, axis and alias from the same task", async () => {
    const task = simulate([dataset, query({ mode: "aggregate", groupBy: ["state"], measure: { fn: "sum", field: "score" }, chart: "bar" })],
        undefined, "按 state 分组，统计 score 总和并显示柱状图")
    const doc = assertDraft(await task.run())
    const chart = doc.components[0]
    const aggregate = doc.queries[0]!.aggregates?.[0]
    assert.ok(chart?.type === "chart" && chart.xField === "state")
    assert.deepEqual(aggregate, { fn: "sum", field: "score", as: chart.yField })
})

test("composite proposals keep their measures without sending an unused full document schema", async () => {
    const proposal = toolCall("propose_workspace", { mode: "operations", presentation: "live", candidate: { operations: [
        { type: "query.add", query: { id: "metrics", datasourceId: sourceId, table, fields: ["total", "mean"],
            aggregates: [{ fn: "sum", field: "score", as: "total" }, { fn: "avg", field: "score", as: "mean" }] } },
        ...["total", "mean"].map((field, i) => ({ type: "component.add", component: { type: "metric", id: field,
            title: i ? "昨天均值" : "今天总和", field, queryId: "metrics", period: { field: "stamp", range: ranges[i] } } })),
    ] } })
    const task = simulate([proposal], { kind: "add", outputs: ["metric", "metric"] }, "今天 SUM(score)，昨天 AVG(score)")
    const blocks = await task.run()
    assert.ok(task.requests[0]?.tools.includes("list_workspace_capabilities"))
    assert.ok(!task.requests[0]?.tools.includes("propose_workspace"))
    assert.ok(blocks[0]?.kind === "draft", JSON.stringify(blocks))
    assert.equal(blocks[0].document.components.length, 3)
})

test("different languages, old labels and the single observed date column do not modify valid arguments", async () => {
    const submitted = { field: "stamp", ranges: [ranges[2], ranges[0]] }
    for (const text of ["使用昨天的统计", "Use the trailing year", "换成另外一个范围", "昨日分の件数"]) {
        const task = simulate([dataset, query({ mode: "count", periods: submitted, filters: [filter] })], undefined, text)
        const document = assertDraft(await task.run())
        assert.deepEqual(document.components.map(c => c.type === "count" && c.period?.range), submitted.ranges)
        assert.deepEqual(document.queries[0]?.filters, [filter])
        assert.equal(task.requests.length, 2)
    }
})

test("replanning an edit discards its first output contract and keeps the original document and authorization", async () => {
    const plans = [append, { kind: "add", outputs: ["metric"] }]
    const bad = query({ mode: "count", chart: "bar" })
    const metric = query({ mode: "aggregate", measure: { field: "score", fn: "avg" } })
    const task = simulate([bad, toolCall("replan", {}), metric], plans, "增加一项统计")
    const document = assertDraft(await task.run())
    assert.deepEqual(document.queries[0], before.queries[0])
    assert.deepEqual(document.components[0], before.components[0])
    assert.equal(document.components.length, 2)
    assert.equal(document.queries[1]?.aggregates?.[0]?.fn, "avg")
    assert.equal(plans.length, 0)
    assert.deepEqual(task.repairs, ["accepted"])
})
