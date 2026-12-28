import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { displayScope } from "../../server/ai/display-scope.js"
import { publicTimeCaptions } from "../../server/ai/time-projection.js"
import { describeForModel } from "../../server/ai/candidate-editor.js"
import { retainChartConfig } from "../../server/ai/chart-config.js"
import { planningContext } from "../../server/ai/planning-context.js"
import { matchesPlan } from "../../server/ai/edit-result.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { describeVersionChanges } from "../../server/workspaces/version-changes.js"
import { fixturePrepareRead, fixtureSchema } from "../fixtures/assistant-input.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, finishDraft, scriptedDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const source = {
    getPublic: () => ({ id, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
    describe: async () => fixtureSchema({
        warnings: [],
        tables: [{ name: "data", columns: [
            { name: "created", type: "DATETIME" }, { name: "user", type: "INTEGER" }, { name: "state", type: "TEXT" },
        ] }],
    }),
}
const query = {
    id: "q",
    datasourceId: id,
    table: "data",
    fields: ["day", "total"],
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT DATE(created) AS day, COUNT(DISTINCT \"user\") AS total FROM data GROUP BY DATE(created) ORDER BY day ASC",
    timeAxis: { field: "created", as: "day", unit: "day" },
    annotations: { measures: [{ field: "user", fn: "countDistinct", as: "total" }], dimensions: ["day"] },
}
const custom = { range: { type: "fixed", from: "2025-02-01", to: "2025-02-28" }, unit: "week", fill: "zero" }
const chart = {
    id: "trend", type: "chart", title: "趋势", chartType: "line", queryId: "q", xField: "day", yField: "total",
    time: custom, fieldLabels: [{ field: "total", label: "人数" }], valueFormat: { format: "number" },
}
const original = workspaceDocumentSchema.parse({
    version: 2, title: "统计", queries: [{ ...query, sql:query.sql.replace(" GROUP BY", " WHERE state = :state GROUP BY"),parameters:{state:"private-value"} }],
    components: [chart, { ...chart, id: "bars", chartType: "bar", time: { range: { type: "rolling", unit: "day", count: 7 } } }],
})
test("previous instructions and goals cannot echo saved unit or alternate date spellings", () => {
    const full = workspaceDocumentSchema.parse({ ...original, components: [{ ...chart, appearance: { unit: "内部单位" } }] })
    const { project } = displayScope(undefined, undefined, full)
    for (const text of ["原图从 2025年2月1日 开始", "到2025/2/28", "起点２０２５－２－１", "沿用内部单位"]) {
        assert.equal(project(text), undefined)
    }
    assert.equal(project("改成柱状图"), "改成柱状图")
})

const task = { datasourceIds: [id], instruction: "按月统计", current: original }
const change = (time: object) => ({ type: "component.update", componentId: chart.id, changes: { time } })
const action = { kind: "update", targetId: chart.id, aspect: "time" } as const
const privateDates = /2025-02-01|2025-02-28/

function assertProjection(value: unknown) {
    const payload = JSON.stringify(value)
    assert.doesNotMatch(payload, privateDates)
    assert.match(payload, /private-value/)
}

test("fixed ranges must be executable dates in chronological order", () => {
    for (const range of [{ ...custom.range, from: "2025-02-29" }, { ...custom.range, from: "2025-03-01" }, { type: "fixed" }]) {
        const invalid = { ...original, components: [{ ...chart, time: { ...custom, range } }] }
        assert.equal(workspaceDocumentSchema.safeParse(invalid).success, false)
    }
})

test("date redaction protects captions in different languages without masking structural identifiers", () => {
    const binding = { table: "events_2025", fields: ["rank_2025"], id: "series_2025" }
    for (const title of ["February 2025", "2025年二月", "2025/02/01"]) {
        assert.deepEqual(publicTimeCaptions(original, { title, binding }), { title: "指定时段", binding })
    }
})

test("restoring date captions never rewrites a SQL binding called title", async () => {
    const sql = query.sql.replace(" GROUP BY", " WHERE state = :title GROUP BY")
    const current = workspaceDocumentSchema.parse({ ...original, title: "2025-02-01 报表",
        queries: [{ ...query, sql, parameters: { title: "ref-2025" } }],
    })
    const visible = describeForModel(current)
    assert.equal(visible.title, "指定时段")
    assert.deepEqual(visible.queries[0]?.parameters, { title: "ref-2025" })
    assert.deepEqual(publicTimeCaptions(current, current).queries, current.queries)
    const parameters = { title: "指定时段" }
    const restored = retainChartConfig(current, { ...visible, queries: [{ ...current.queries[0], parameters }] })
    assert.equal(restored.title, current.title)
    assert.deepEqual(restored.queries, [{ ...current.queries[0], parameters }])
    const updated = await scriptedDraft(source, { ...task, current, instruction: "修改查询条件" }, "replace", () => ({
        ...visible, queries: [{ id: query.id, datasourceId: id, sql, timeAxis: query.timeAxis, parameters }],
    }))
    assert.equal(updated.title, current.title)
    assert.deepEqual(updated.queries[0]?.parameters, parameters)
    assert.equal(updated.queries[0]?.sql, sql)
    assert.deepEqual(updated.components, current.components)
    assert.equal(current.queries[0]?.parameters?.title, "ref-2025")
})

test("saved periods and their captions are private on both planning and replacement", async () => {
    const current = workspaceDocumentSchema.parse({
        version: 2, title: "2025-02-01 报表", description: "截至2025年2月28日",
        queries: [{
            id: "list",
            datasourceId: id,
            table: "data",
            fields: ["user", "created"],
            operation: { id: "data.query", version: 2 } as const,
            sql: "SELECT \"user\", created FROM data",
        },
            { ...query,sql:query.sql.replace(" FROM",', COUNT("user") AS events FROM'), fields: [...query.fields, "events"], annotations: { ...query.annotations, measures: [...query.annotations.measures, { field: "user", fn: "count", as: "events" }] } }],
        components: [{ type: "table", id: "events", queryId: "list", title: "2025年2月1日明细",
            panel: { id: "p", mode: "group", title: "2025-02-01 报表", tab: "2025/02/01", text: "截至2025年2月28日" },
            columns: [{ field: "user", label: "2025-02-28 用户" }], period: { field: "created", range: custom.range } },
            { ...chart, series: [{ field: "events", label: "2025-02-01 事件" }] }],
    })
    const wire = JSON.stringify([planningContext(current), describeForModel(current)])
    assert.doesNotMatch(wire, /2025/)
    assert.match(wire, /"period":\{"field":"created","range":\{"type":"fixed"\}\}/)
    assert.equal(displayScope(undefined, undefined, current).project("沿用2025年2月1日"), undefined)
    const renamed = await scriptedDraft(source, { ...task, current, instruction: "标题改成流水报表" },
        "replace", visible => {
            assert.doesNotMatch(JSON.stringify(visible), /2025/)
            return { ...(visible as object), queries:current.queries.map(({id})=>({id})), title: "流水报表" }
        })
    assert.deepEqual(renamed, { ...current, title: "流水报表" })
})

test("a time-only edit hides private dates and keeps the original query, labels and other chart intact", async () => {
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            assertProjection(input)
            return toolCall("plan_workspace", { actions: [action] })
        },
        async request(input) {
            assertProjection(input)
            const { results } = input as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            assert.match(JSON.stringify(results), /"range":\{"type":"fixed"\}/)
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [change({ unit: "month" })] } })
        },
    }))
    const [block] = await assistant.turn(assistantInput(task), turnOptions)
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document, { ...original, components: [{ ...chart, time: { ...custom, unit: "month" } }, original.components[1]] })
    assert.deepEqual(describeVersionChanges(original, block.document), ["「趋势」时间粒度改为按月统计"])
    assert.deepEqual(original.components[0], chart)
})

test("a preset drops private bounds, but unrelated updates and complete replacements retain them", async () => {
    const updated = await scriptedDraft(source, { ...task, instruction: "改为最近 30 天，缺失留空" }, "operations", () => ({
        operations: [change({ range: { type: "rolling", unit: "day", count: 30 }, fill: "gap" })],
    }))
    assert.deepEqual(updated.components[0], { ...chart, time: { range: { type: "rolling", unit: "day", count: 30 }, unit: "week", fill: "gap" } })
    const changes = describeVersionChanges(original, updated)
    assert.deepEqual(changes, ["「趋势」时间范围改为最近 30 天", "「趋势」缺失时段改为留空"])
    assert.doesNotMatch(JSON.stringify(changes), /2025-02-01|2025-02-28|private-value/)
    for (const omit of [false, true]) {
        const renamed = await scriptedDraft(source, { ...task, instruction: "改名" }, "replace", (visible) => {
            assertProjection(visible)
            const copy = visible as typeof original
            const first = copy.components[0]!
            assert.ok(first.type === "chart")
            if (omit) delete first.time
            first.title = "新标题"
            return { ...copy, queries:copy.queries.map(({id})=>({id})) }
        })
        assert.deepEqual(renamed.components[0], { ...chart, title: "新标题" })
    }
})

test("custom dates follow the structured plan for both new and existing queries", async () => {
    const execute = async (instruction: string) => {
        const assistant = new WorkspaceAssistant(source, () => ({
            async request(input) {
                const { results } = input as MockContext
                if (!results.length) return toolCall("describe_dataset", { sourceId: id, tableName: "data" })
                if (results.length > 1) return finishDraft(results[1]!.ref)
                return toolCall("propose_workspace", { mode: "create",
                    candidate: {
                    version: 2, title: "统计", queries: [{id:query.id, datasourceId:id,sql:query.sql,timeAxis:query.timeAxis}], components: [chart],
                } })
            },
        }))
        const [block] = await assistant.turn(assistantInput({ datasourceIds: [id], instruction }), turnOptions)
        return block
    }
    const accepted = await execute("2025年2月1日到2025年2月28日，按周统计，缺失补零")
    assert.ok(accepted?.kind === "draft")
    assert.deepEqual(accepted.document.components[0], chart)
    const equivalent = await execute("按周统计")
    assert.ok(equivalent?.kind === "draft")
    assert.deepEqual(equivalent.document.components[0], chart)
    const assistant = new WorkspaceAssistant(source, () => ({
        async request() {
            const component = { ...chart, id: "another" }
            return toolCall("propose_workspace", { mode: "operations", presentation: "live",
                candidate: { operations: [{ type: "component.add", component }] } })
        },
    }))
    const [added] = await assistant.turn(assistantInput(task), turnOptions)
    assert.ok(added?.kind === "draft")
    assert.deepEqual(added.document.components.at(-1), { ...chart, id: "another" })
})

test("a different time scope is not a duplicate view, and a planned copy can reuse the original custom interval", async () => {
    for (const kind of ["addView", "copy", "changeView"]) {
        const assistant = new WorkspaceAssistant(source, () => ({
            async planEdit(input) {
                assertProjection(input)
                const plan = { kind, targetId: chart.id, ...(kind !== "copy" && { chartType: "bar" }) }
                return toolCall("plan_workspace", { actions: [plan] })
            },
            async request() { throw Error("A view operation should compile locally") },
        }))
        const [block] = await assistant.turn(assistantInput(task), turnOptions)
        assert.ok(block?.kind === "draft")
        const view = block.document.components[kind === "changeView" ? 0 : 1]
        assert.ok(view?.type === "chart")
        assert.deepEqual(view.time, custom)
        assert.deepEqual(block.document.queries, original.queries)
        assert.deepEqual(block.document.components.at(-1), original.components[1])
    }
})

test("a mixed metric and chart addition can reuse a custom range without exposing the dates", async () => {
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            assertProjection(input)
            return toolCall("plan_workspace", { actions: [
                { kind: "addView", targetId: "trend", chartType: "bar" }, { kind: "add", outputs: ["metric"] },
            ] })
        },
        async request(input) {
            assertProjection(input)
            const { results } = input as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            const source = (results[0]!.data as typeof original).components[0]!
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [
                { type: "component.add", component: { ...source, id: "extra", chartType: "bar" } },
                { type: "component.add", component: { type: "metric", id: "value", title: "人数", queryId: "q", field: "total" } },
            ] } })
        },
    }))
    const [block] = await assistant.turn(assistantInput({ ...task, instruction: "趋势再加个柱状图和人数卡" }), turnOptions)
    assert.ok(block?.kind === "draft")
    const added = block.document.components.find((item) => item.id === "extra")
    assert.ok(added?.type === "chart")
    assert.deepEqual(added.time, custom)
    assert.deepEqual(block.document.queries, original.queries)
})

test("time plans cannot switch queries, change formats, or silently widen a retry", () => {
    const after = workspaceDocumentSchema.parse({ ...original, components: [
        { ...chart, time: { ...custom, range: { ...custom.range, to: "2025-03-01" } } }, original.components[1],
    ] })
    assert.deepEqual(describeVersionChanges(original, after), ["「趋势」调整了自定义时间范围"])
    assert.ok(matchesPlan(original, after, { actions: [action] }))
    assert.ok(!matchesPlan(original, after, { actions: [{ ...action, aspect: "presentation" }] }))
    for (const patch of [{ title: "其他" }, { yField: "other" }, { queryId: "other" }, { valueFormat: { format: "plain" } }] as const) {
        const modified = { ...after, components: [{ ...after.components[0]!, ...patch }, after.components[1]!] }
        assert.ok(!matchesPlan(original, modified, { actions: [action] }))
    }
    for (const unit of ["second", "minute", "15m", "3h", null]) {
        const result = prepareWorkspaceEdit(original, { operations: [change({ unit })] })
        assert.ok(result && workspaceDocumentSchema.safeParse(result.document).success)
        const first = result.document.components[0]
        assert.ok(first?.type === "chart")
        assert.equal(first.time?.unit, unit ?? undefined)
        assert.deepEqual(first.time?.range, custom.range)
        assert.equal(first.time?.fill, "zero")
        assert.ok(matchesPlan(original, result.document, { actions: [action] }))
    }
    for (const patch of [{}, { unit: "61s" }, { from: "2025-02-30" }, { range: "today", from: "2025-02-14" }]) {
        const result = prepareWorkspaceEdit(original, { operations: [change(patch)] })
        assert.ok(!result || !workspaceDocumentSchema.safeParse(result.document).success)
    }
    const addition = (time: object) => ({ operations: [
        { type: "query.add", query }, { type: "component.add", component: { ...chart, time } },
    ] })
    const result = prepareWorkspaceEdit(null, addition(custom), true)
    assert.ok(result)
    assert.notDeepEqual(result.document, prepareWorkspaceEdit(null, addition({ unit: "day" }), true)?.document)
})

test("AI charts keep precise comparison rules without persisting the viewer's clock or drill selection", () => {
    const range = { type: "rolling", unit: "minute", count: 90 }
    const time = { unit: "hour", range }
    for (const comparison of ["previous", "year"]) {
        const spec = { ...chart, analysis: { comparison }, time }
        const document = workspaceDocumentSchema.parse({ ...original, components: [spec] })
        const projected = JSON.stringify([describeForModel(document), planningContext(document)])
        assert.match(projected, /"minute"/)
        assert.doesNotMatch(projected, /"anchor"|"clip"|"matches"|"interval"/)
        for (const navigation of [{ anchor: Date.now() }, { compare: comparison }, { clip: { from: custom.range.from, to: custom.range.to } }]) {
            const component = { ...spec, time: { ...time, ...navigation } }
            assert.equal(workspaceDocumentSchema.safeParse({ ...original, components: [component] }).success, false)
        }
    }
})
