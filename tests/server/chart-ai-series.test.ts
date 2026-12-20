import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { matchesPlan } from "../../server/ai/edit-result.js"
import { additionScope, matchesAddition, prepareWorkspaceEdit } from "../../server/ai/workspace-edit.js"
import { describeVersionChanges } from "../../server/workspaces/version-changes.js"
import { assistantInput, scriptedDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const source = {
    getPublic: () => ({ id, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    describe: async () => ({
        preferences: emptyDatasourcePreferences(), warnings: [],
        tables: [{ name: "data", columns: [
            { name: "created", type: "DATETIME" }, { name: "user", type: "INTEGER" }, { name: "state", type: "TEXT" },
            { name: "amount", type: "INTEGER" }, { name: "region", type: "TEXT" },
        ] }],
    }),
}
const sum = { field: "amount", fn: "sum", as: "gross" } as const
const query = {
    id: "q", datasourceId: id, table: "data", fields: ["day", "total"],
    timeBucket: { field: "created", as: "day", unit: "day" }, groupBy: ["day"],
    aggregates: [{ field: "user", fn: "countDistinct", as: "total" }],
    filters: [{ field: "state", operator: "eq", value: "private-value" }],
    orderBy: { field: "day", direction: "asc" },
}
const chart = {
    id: "trend", type: "chart", title: "趋势", chartType: "line", queryId: "q", xField: "day", yField: "total",
    time: { range: { type: "fixed", from: "2025-02-01", to: "2025-02-28" } }, fieldLabels: [{ field: "total", label: "人数" }],
}
const series = [{ field: "gross", label: "Revenue", axis: "right", mark: "bar", format: { format: "currency", currency: "CNY" } }]
const base = workspaceDocumentSchema.parse({ version: 2, title: "统计", queries: [query], components: [chart] })
const withMeasure = { ...query, fields: [...query.fields, "gross"], aggregates: [...query.aggregates, sum] }
const multiple = workspaceDocumentSchema.parse({ ...base, queries: [withMeasure], components: [{ ...chart, series }] })
const extra = { id: "also", type: "metric", title: "人数", field: "total", queryId: query.id }
const plan = { actions: [{ kind: "update", targetId: chart.id, aspect: "series" }] } as const
const patch = (changes: object) => ({ operations: [{ type: "component.update", componentId: chart.id, changes }] })
const privateValues = /2025-02-01|2025-02-28|private-value/
const task = { datasourceIds: [id], current: base, instruction: "同时看销售额" }

test("series additions compose with style and time while retaining query ownership checks", () => {
    const actions = [...plan.actions, { ...plan.actions[0], aspect: "appearance" } as const,
        { ...plan.actions[0], aspect: "time" } as const]
    const component = { ...chart, series, appearance: { grid: false }, time: { ...chart.time, unit: "month" } }
    const result = workspaceDocumentSchema.parse({ ...multiple, components: [component] })
    assert.ok(matchesPlan(base, result, { actions }))
    const widened = workspaceDocumentSchema.parse({ ...result, queries: [{ ...withMeasure, filters: [] }] })
    assert.ok(!matchesPlan(base, widened, { actions }))
    const shared = workspaceDocumentSchema.parse({ ...base, components: [chart, extra] })
    const changed = workspaceDocumentSchema.parse({ ...result, components: [component, extra] })
    assert.ok(!matchesPlan(shared, changed, { actions }))
})

async function update(current: typeof base, changes: object, read = true) {
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            assert.doesNotMatch(JSON.stringify(input), privateValues)
            return toolCall("plan_workspace", plan)
        },
        async request(input) {
            assert.doesNotMatch(JSON.stringify(input), privateValues)
            const { results } = input as MockContext
            if (!results.length && read) return toolCall("describe_dataset", { sourceId: id, tableName: "data" })
            return toolCall("propose_workspace", { mode: "operations", candidate: patch(changes) })
        },
    }))
    const [block] = await assistant.turn(assistantInput({ ...task, current }), turnOptions)
    assert.ok(block?.kind === "draft" && block.document.version === 2)
    return block.document
}

test("new chart series use a single verified query and preserve per-series settings", async () => {
    const created = await scriptedDraft(source, { instruction: "看销售额与人数", datasourceIds: [id] }, "create", () => ({
        ...multiple, queries: [{ ...withMeasure, filters: [] }], components: [{ ...chart, series, time: { range: { type: "rolling", unit: "day", count: 30 } } }],
    }), "data")
    assert.equal(created.queries.length, 1)
    const item = created.components[0]
    assert.ok(item?.type === "chart")
    assert.deepEqual(item.series, series)
    const revised = await update(multiple, { series: [{ field: "gross", mark: "line" }] }, false)
    assert.deepEqual(revised.components[0], { ...chart, series: [{ ...series[0], mark: "line" }] })
    assert.deepEqual(revised.queries, multiple.queries)
    assert.deepEqual(describeVersionChanges(multiple, revised), ["「趋势」调整了系列「gross」的图形"])
    for (const clear of [[], null]) {
        const result = await update(revised, { series: clear }, false)
        assert.deepEqual(result.components[0], chart)
        assert.deepEqual(result.queries, multiple.queries)
        assert.deepEqual(describeVersionChanges(revised, result), ["「趋势」移除指标系列 gross"])
    }
})

test("a verified measure can extend the original chart query without exposing its private conditions or custom interval", async () => {
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit() { return toolCall("plan_workspace", plan) },
        async request(input) {
            assert.doesNotMatch(JSON.stringify(input), privateValues)
            const { results } = input as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            if (results.length === 1) return toolCall("describe_dataset", { sourceId: id, tableName: "data" })
            const visible = results[0]!.data as typeof base
            return toolCall("propose_workspace", { mode: "replace", candidate: {
                ...visible, queries: [{ ...withMeasure, filters: visible.queries[0]!.filters }],
                components: [{ ...visible.components[0], series }],
            } })
        },
    }))
    const [block] = await assistant.turn(assistantInput(task), turnOptions)
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document, multiple)
    assert.doesNotMatch(JSON.stringify(describeVersionChanges(base, block.document)), privateValues)
})

test("a series plan cannot change existing measures, filters, time, limits, source, or another component's read", () => {
    const matches = (left: typeof base, right: typeof base) => matchesPlan(left, right, { actions: [...plan.actions] })
    assert.ok(matches(base, multiple))
    for (const changed of [
        { filters: [] }, { datasourceId: randomUUID() }, { limit: 30 }, { offset: 2 },
        { aggregates: [{ ...query.aggregates[0], fn: "count" }, sum] },
        { fields: [...withMeasure.fields, "unused"], aggregates: [...withMeasure.aggregates, { ...sum, as: "unused" }] },
    ]) {
        const altered = workspaceDocumentSchema.parse({ ...multiple, queries: [{ ...withMeasure, ...changed }] })
        assert.ok(!matches(base, altered))
    }
    const addOther = (doc: typeof base) => workspaceDocumentSchema.parse({ ...doc, components: [...doc.components, extra] })
    assert.ok(!matches(addOther(base), addOther(multiple)))
    const altered = workspaceDocumentSchema.parse({ ...multiple, components: [{ ...chart, series, time: { unit: "day" } }] })
    assert.ok(!matches(base, altered))
    assert.ok(!matchesPlan(base, multiple, { actions: [{ ...plan.actions[0], aspect: "presentation" }] }))
})

test("dimension splitting checks evidence and ownership, and removing it restores one group per x value", async () => {
    const split = await update(base, { splitBy: "region" })
    assert.deepEqual(split.queries[0]?.fields, ["day", "total", "region"])
    assert.deepEqual(split.queries[0]?.groupBy, ["day", "region"])
    assert.deepEqual(split.components[0], { ...chart, splitBy: "region" })
    assert.deepEqual(await update(split, { splitBy: null }, false), base)
    assert.match(describeVersionChanges(split, base).join(" "), /取消按维度拆分系列/)
    await assert.rejects(update(base, { splitBy: "region" }, false), { reason: "ai_invalid_workspace" })
    const shared = workspaceDocumentSchema.parse({ ...split, components: [...split.components, extra] })
    assert.equal(prepareWorkspaceEdit(shared, patch({ splitBy: null })), undefined)
    const retainedGroup = workspaceDocumentSchema.parse({ ...split, components: [chart] })
    assert.ok(!matchesPlan(split, retainedGroup, { actions: [...plan.actions] }))
    await assert.rejects(update(multiple, { splitBy: "region" }), { reason: "ai_invalid_workspace" })
})

test("an additional series has its own numeric display, and label edits change the visible series name", async () => {
    for (const labels of [false, true]) {
        const assistant = new WorkspaceAssistant(source, () => ({
            async planEdit(input) {
                assert.doesNotMatch(JSON.stringify(input), privateValues)
                const context = input as { purpose: string; groups: { fields: { field: string; ref: string }[] }[] }
                if (context.purpose === "statistic_labels") {
                    const gross = context.groups[0]!.fields.find((item) => item.field === "gross")!
                    return toolCall("name_fields", { labels: [{ ref: gross.ref, label: "销售额" }] })
                }
                assert.match(JSON.stringify(input), /"role":"series"/)
                const action = labels ? { kind: "labelFields", scope: "charts", language: "custom" }
                    : { kind: "formatField", targetId: "trend", role: "series", field: "gross", display: { format: "number" } }
                return toolCall("plan_workspace", { actions: [action] })
            },
            async request() { throw Error("No new query is needed") },
        }))
        const [block] = await assistant.turn(assistantInput({ ...task, current: multiple }), turnOptions)
        assert.ok(block?.kind === "draft")
        const item = block.document.components[0]
        assert.ok(item?.type === "chart")
        assert.deepEqual(item.series, [{ ...series[0], ...(labels ? { label: "销售额" } : { format: { format: "number" } }) }])
        assert.deepEqual(item.time, chart.time)
        assert.deepEqual(block.document.queries, multiple.queries)
    }
})

test("duplicate detection and repair preserve all series even on a shared query", () => {
    const single = workspaceDocumentSchema.parse({ ...multiple, components: [chart] })
    const added = workspaceDocumentSchema.parse({ ...multiple, components: [chart, { ...chart, series, id: "other" }] })
    assert.ok(matchesPlan(single, added, { actions: [{ kind: "add", outputs: ["line"] }] }))
    assert.ok(!matchesPlan(single, added, { actions: [{ kind: "addView", targetId: "trend", chartType: "line" }] }))
    const addition = (component: object) => ({ operations: [
        { type: "query.add", query: withMeasure }, { type: "component.add", component },
    ] })
    const scope = additionScope(addition({ ...chart, series }))
    assert.ok(scope)
    assert.ok(matchesAddition(scope, addition({ ...chart, series })))
    assert.ok(!matchesAddition(scope, addition(chart)))
})
