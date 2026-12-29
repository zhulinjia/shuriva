import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { matchesTableView } from "../../server/ai/table-chart-view.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { fixturePrepareRead, fixtureSchema, assistantInput, finishDraft, type MockContext, scriptedDraft, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const table = "activity"
const timeline = {
    id: "daily", datasourceId: id, inputs: ["region"],
    sql: "SELECT DATE(started) AS day, COUNT(seq) AS events FROM activity GROUP BY DATE(started) ORDER BY day",
    timeAxis: { field: "started", as: "day", unit: "day" },
}
const line = { type: "chart", id: "trend", queryId: timeline.id, title: "走势", xField: "day", yField: "events", chartType: "line" }
const sources = {
    getPublic: () => ({ id, name: "统计", engine: "sqlite" as const }),
    prepareRead: fixturePrepareRead,
    isScopeCurrent: () => true,
    describe: async () => fixtureSchema({
        warnings: [],
        tables: [{ name: table, columns: [{ name: "seq", type: "INTEGER" }, { name: "started", type: "DATETIME" },
            { name: "region", type: "TEXT" }] }],
    }),
}

test("a native projection preserves the exact date expression, alias and declared time axis", async () => {
    const doc = await scriptedDraft(sources, { instruction: "按周", datasourceIds: [id] }, "create", () => ({
        version: 2, title: "趋势", queries: [timeline], components: [line],
    }), table)
    assert.equal(doc.queries[0]?.sql, timeline.sql)
    assert.deepEqual(doc.queries[0]?.timeAxis, timeline.timeAxis)
    assert.deepEqual(doc.queries[0]?.fields, ["day", "events"])
})

test("a title never injects a grouping, date expression or a missing time axis", async () => {
    const sql = "SELECT started AS day, seq AS events FROM activity"
    const doc = await scriptedDraft(sources, { instruction: "合计每天的数量", datasourceIds: [id] }, "create", () => ({
        version: 2, title: "按天汇总", queries: [{ id: timeline.id, datasourceId: id, sql }], components: [line],
    }), table)
    assert.equal(doc.queries[0]?.sql, sql)
    assert.equal(doc.queries[0]?.timeAxis, undefined)
})

async function addChart(fixed = false, settings = {}, chartSettings = {}, shared = false) {
    const original = workspaceDocumentSchema.parse({ version: 2, title: "流水",
        queries: [{ id: "list", datasourceId: id, table, fields: ["seq", "started"], operation: queryOperation, inputs: ["region"],
            sql: "SELECT seq, started FROM activity" + (fixed ? " WHERE region = :private" : "") + " ORDER BY started DESC",
            ...fixed && { parameters: { private: "sql-region-value" } } }],
        components: [{ type: "table", id: "original", queryId: "list", title: "流水", ...settings }] })
    const plan = { actions: [{ kind: "addView" as const, targetId: "original", position: "before" as const, chartType: "line" as const }] }
    const assistant = new WorkspaceAssistant(sources, () => ({
        async planEdit(input) {
            assert.doesNotMatch(JSON.stringify(input), /private-constant|2025-04-(11|23)/)
            if (fixed) assert.match(JSON.stringify(input), /sql-region-value/)
            return toolCall("plan_workspace", plan)
        },
        async request(input) {
            assert.doesNotMatch(JSON.stringify(input), /private-constant|2025-04-(11|23)/)
            if (fixed) assert.match(JSON.stringify(input), /sql-region-value/)
            const { results } = input as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            if (results.length === 1) return toolCall("describe_dataset", {sourceId:id,tableName:table})
            if (results.at(-1)?.tool === "propose_workspace") return finishDraft(results.at(-1)!.ref)
            return toolCall("propose_workspace", { mode: "operations", candidate: { placement: "start", operations: [
                ...shared ? [] : [{ type: "query.add", query: timeline }],
                { type: "component.add", component: { ...line, ...shared && { queryId: "list", xField: "started", yField: "seq" }, ...chartSettings } },
            ] } })
        },
    }))
    const [reply] = await assistant.turn(assistantInput({ current: original, datasourceIds: [id],
        instruction: "明细照旧，上面来一张按天统计的折线图" }), turnOptions)
    return { reply, original }
}

test("a new view receives the original SQL definition without automatically inheriting its parameters or dropping control defaults", async () => {
    const { reply, original } = await addChart(true)
    assert.ok(reply?.kind === "draft")
    assert.equal(reply.document.queries.find(q => q.id === timeline.id)?.parameters, undefined)
    assert.deepEqual(reply.document.queries.find(q => q.id === "list"), original.queries[0])
    const control = { id: "area", label: "地区", field: "region", operator: "eq", valueType: "text" }
    const same = { pageFilters: [control] }
    assert.equal((await addChart(false, same, same)).reply?.kind, "draft")
    for (const shared of [false, true]) {
        for (const key of ["controls", "pageFilters"]) {
            const result = await addChart(false, { [key]: [{ ...control, defaultValue: "private-constant" }] }, {}, shared)
            assert.equal(result.reply?.kind, "question")
        }
        assert.equal((await addChart(false, {}, { pageFilters: [control] }, shared)).reply?.kind, "question")
    }
})

function matchesView(before: ReturnType<typeof workspaceDocumentSchema.parse>, result: typeof before) {
    const source = before.components[0]
    const chart = result.components.find(c => c.type === "chart")
    return source?.type === "table" && chart && matchesTableView(source, before.queries[0]!, chart, before, result)
}

test("a table view keeps its time scope on plain rows and on the same time axis", async () => {
    for (const range of [{ type: "fixed", from: "2025-04-11", to: "2025-04-23" },
        { type: "calendar", unit: "month", startDay: 10, endDay: 30 }]) {
        const period = { field: "started", range }
        for (const shared of [false, true]) {
            const { reply, original } = await addChart(true, { period }, {}, shared)
            assert.ok(reply?.kind === "draft")
            const doc = reply.document
            const view = doc.components[0]
            assert.ok(view?.type === "chart")
            assert.deepEqual(view.period, shared ? period : undefined)
            assert.deepEqual(view.time?.range, shared ? undefined : range)
            assert.deepEqual(doc.components[1], original.components[0])
            assert.ok(matchesView(original, doc))
            const { period: _period, time: _time, ...widened } = view
            assert.equal(matchesView(original, { ...doc, components: [widened, doc.components[1]!] }), false)
            const different = { type: "rolling", unit: "hour", count: 8 }
            const settings = shared ? { period: { field: "started", range: different } } : { time: { range: different } }
            assert.equal((await addChart(false, { period }, settings, shared)).reply?.kind, "question")
        }
    }
})

test("a grouped chart can be a table view without replacing its list or changing the data scope", async () => {
    const { reply, original } = await addChart()
    assert.ok(reply?.kind === "draft")
    const doc = reply.document
    assert.deepEqual(doc.components[1], original.components[0])
    assert.deepEqual(doc.queries.find(q => q.id === "list"), original.queries[0])
    assert.ok(matchesView(original, doc))
    const query = doc.queries.find(q => q.id === timeline.id)!
    for (const change of [{ datasourceId: randomUUID() }, { table: "another" }]) {
        const altered = workspaceDocumentSchema.parse({ ...doc, queries: [original.queries[0], { ...query, ...change }] })
        assert.equal(matchesView(original, altered), false)
    }
    assert.equal(matchesView(original, { ...doc, components: doc.components.toReversed() }), true)
})
