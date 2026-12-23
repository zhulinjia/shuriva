import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { completeTimeGrouping } from "../../server/ai/proposal-queries.js"
import { matchesPlan } from "../../server/ai/edit-result.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, finishDraft, type MockContext, scriptedDraft, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const table = "activity"
const timeline = {
    id: "daily", datasourceId: id, table, fields: ["day", "events"],
    timeBucket: { field: "started", as: "day", unit: "day" },
    aggregates: [{ field: "seq", fn: "count", as: "events" }],
    orderBy: { field: "day", direction: "asc" },
}
const line = { type: "chart", id: "trend", queryId: timeline.id, title: "走势", xField: "day", yField: "events", chartType: "line" }
const sources = {
    getPublic: () => ({ id, name: "统计", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    describe: async () => ({
        preferences: emptyDatasourcePreferences(), warnings: [],
        tables: [{ name: table, columns: [{ name: "seq", type: "INTEGER" }, { name: "started", type: "DATETIME" },
            { name: "region", type: "TEXT" }] }],
    }),
}

test("creation and incremental additions bind the single declared time dimension before normal validation", async () => {
    const draft = await scriptedDraft(sources, { instruction: "逐天看下趋势", datasourceIds: [id] }, "create",
        () => ({ version: 2, title: "每日趋势", queries: [timeline], components: [line] }), table)
    assert.deepEqual(draft.queries[0]?.groupBy, ["day"])
    const current = workspaceDocumentSchema.parse({ version: 2, title: "流水",
        queries: [{ id: "list", datasourceId: id, table, fields: ["seq", "started"] }],
        components: [{ type: "table", id: "original", queryId: "list", title: "流水" }] })
    for (const query of [timeline, { ...timeline, groupBy: ["day"] }]) {
        const result = await scriptedDraft(sources, { current, instruction: "保留流水，另加按日趋势", datasourceIds: [id] },
            "operations", () => ({ operations: [
                { type: "query.add", query }, { type: "component.add", component: line, beforeId: "original" },
            ] }), table)
        assert.deepEqual(result.queries.find(q => q.id === "daily")?.groupBy, ["day"])
        assert.deepEqual(result.queries.find(q => q.id === "list"), current.queries[0])
        assert.deepEqual(result.components.find(c => c.id === "original"), current.components[0])
    }
    assert.equal("groupBy" in timeline, false)
})

test("never infer undeclared dimensions or correct unrelated queries", () => {
    for (const patch of [{ timeBucket: undefined }, { groupBy: ["started"] }, { groupBy: ["seq"] }, { groupBy: ["started", "seq"] },
        { fields: ["day", "events", "seq"] }, { fields: ["day", "day"] }, { distinct: true },
        { timeBucket: { field: "started", as: "day", unit: "invalid" } }, { sql: "SELECT 1" }]) {
        const query = { ...timeline, ...patch }
        assert.equal(completeTimeGrouping(query), query)
    }
})

async function addChart(fixed = false, settings = {}, chartSettings = {}, shared = false) {
    const original = workspaceDocumentSchema.parse({ version: 2, title: "流水",
        queries: [{ id: "list", datasourceId: id, table, fields: ["seq", "started"], orderBy: { field: "started", direction: "desc" },
            filters: fixed ? [{ field: "region", operator: "eq", value: "private-constant" }] : [] }],
        components: [{ type: "table", id: "original", queryId: "list", title: "流水", ...settings }] })
    const plan = { actions: [{ kind: "addView" as const, targetId: "original", position: "before" as const, chartType: "line" as const }] }
    const assistant = new WorkspaceAssistant(sources, () => ({
        async planEdit(input) {
            assert.doesNotMatch(JSON.stringify(input), /private-constant|2025-04-(11|23)/)
            return toolCall("plan_workspace", plan)
        },
        async request(input) {
            assert.doesNotMatch(JSON.stringify(input), /private-constant|2025-04-(11|23)/)
            const { results } = input as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            if (results.at(-1)?.tool === "propose_workspace") return finishDraft(results.at(-1)!.ref)
            return toolCall("propose_workspace", { mode: "operations", candidate: { placement: "start", operations: [
                ...shared ? [] : [{ type: "query.add", query: timeline }],
                { type: "component.add", component: { ...line, ...shared && { queryId: "list", xField: "started", yField: "seq" }, ...chartSettings } },
            ] } })
        },
    }))
    const [reply] = await assistant.turn(assistantInput({ current: original, datasourceIds: [id],
        instruction: "明细照旧，上面来一张按天统计的折线图" }), turnOptions)
    return { reply, original, plan }
}

test("table views inherit private conditions but cannot drop control defaults or invent page filters", async () => {
    const { reply, original } = await addChart(true)
    assert.ok(reply?.kind === "draft")
    assert.deepEqual(reply.document.queries.find(q => q.id === timeline.id)?.filters, original.queries[0]?.filters)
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

test("a table view keeps its time scope on plain rows and on the same time axis", async () => {
    for (const range of [{ type: "fixed", from: "2025-04-11", to: "2025-04-23" },
        { type: "calendar", unit: "month", startDay: 10, endDay: 30 }]) {
        const period = { field: "started", range }
        for (const shared of [false, true]) {
            const { reply, original, plan } = await addChart(true, { period }, {}, shared)
            assert.ok(reply?.kind === "draft")
            const doc = reply.document
            const view = doc.components[0]
            assert.ok(view?.type === "chart")
            assert.deepEqual(view.period, shared ? period : undefined)
            assert.deepEqual(view.time?.range, shared ? undefined : range)
            assert.deepEqual(doc.components[1], original.components[0])
            assert.ok(matchesPlan(original, doc, plan))
            const { period: _period, time: _time, ...widened } = view
            assert.equal(matchesPlan(original, { ...doc, components: [widened, doc.components[1]!] }, plan), false)
            const different = { type: "rolling", unit: "hour", count: 8 }
            const settings = shared ? { period: { field: "started", range: different } } : { time: { range: different } }
            assert.equal((await addChart(false, { period }, settings, shared)).reply?.kind, "question")
        }
    }
})

test("a grouped chart can be a table view without replacing its list or changing the data scope", async () => {
    const { reply, original, plan } = await addChart()
    assert.ok(reply?.kind === "draft")
    const doc = reply.document
    assert.deepEqual(doc.components[1], original.components[0])
    assert.deepEqual(doc.queries.find(q => q.id === "list"), original.queries[0])
    assert.ok(matchesPlan(original, doc, plan))
    const query = doc.queries.find(q => q.id === timeline.id)!
    for (const change of [{ datasourceId: randomUUID() }, { table: "another" }, { aggregates: [{ ...query.aggregates![0], field: "private" }] },
        { timeBucket: { ...query.timeBucket, field: "unrelated" } }, { filters: [{ field: "seq", operator: "eq", value: 1 }] }]) {
        const altered = workspaceDocumentSchema.parse({ ...doc, queries: [original.queries[0], { ...query, ...change }] })
        assert.equal(matchesPlan(original, altered, plan), false)
    }
    assert.equal(matchesPlan(original, { ...doc, components: doc.components.toReversed() }, plan), false)
})
