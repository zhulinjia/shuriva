import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { unavailableExplanation, fixturePrepareRead, fixtureSchema } from "../fixtures/assistant-input.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { describeForModel } from "../../server/ai/candidate-editor.js"
import { componentContracts, modelOperations } from "../../server/ai/schemas/proposal-parameters.js"
import { matchesEdit } from "../../server/workspaces/editing/operations.js"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { describeVersionChanges } from "../../server/workspaces/version-changes.js"
import { assertClarification, assertDraft, assistantInput, scriptedDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const source = {
    getPublic: () => ({ id, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
    describe: async () => fixtureSchema({
        warnings: [],
        tables: [{ name: "data", columns: [
            { name: "created", type: "DATETIME" }, { name: "user", type: "INTEGER" }, { name: "state", type: "TEXT" },
            { name: "amount", type: "INTEGER" }, { name: "region", type: "TEXT" },
        ] }],
    }),
}
const sum = { field: "amount", fn: "sum", as: "gross" } as const
const query = {
    id: "q",
    datasourceId: id,
    table: "data",
    fields: ["day", "total"],
    filters: [],
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT DATE(created) AS day, COUNT(DISTINCT \"user\") AS total FROM data WHERE state = :p0 GROUP BY DATE(created) ORDER BY day ASC",
    parameters: {"p0":"private-value"},
    timeAxis: { field: "created", as: "day", unit: "day" },
    annotations: { measures: [{ field: "user", fn: "countDistinct", as: "total" }], dimensions: ["day"] },
}
const chart = {
    id: "trend", type: "chart", title: "趋势", chartType: "line", queryId: "q", xField: "day", yField: "total",
    time: { range: { type: "fixed", from: "2025-02-01", to: "2025-02-28" } }, fieldLabels: [{ field: "total", label: "人数" }],
}
const series = [{ field: "gross", label: "Revenue", axis: "right", mark: "bar" }]
const modelSeries = [{ field: "gross", axis: "right", mark: "bar" }]
const fieldLabels = [...chart.fieldLabels, { field: "gross", label: "Revenue" }]
const base = workspaceDocumentSchema.parse({ version: 3, title: "统计", queries: [query], components: [chart] })
const withMeasure = { ...query, fields: [...query.fields, "gross"], sql: query.sql.replace(" FROM", ", SUM(amount) AS gross FROM"), annotations: { ...query.annotations, measures: [...query.annotations.measures, sum] } }
const multiple = workspaceDocumentSchema.parse({ ...base, queries: [withMeasure], components: [{ ...chart, series }] })
const projected = workspaceDocumentSchema.parse({ ...base, queries:[withMeasure] })
const extra = { id: "also", type: "metric", title: "人数", field: "total", queryId: query.id }
const patch = (changes: object) => ({ operations: [{ type: "component.update", componentId: chart.id, changes }] })
const privateDates = /2025-02-01|2025-02-28/
const task = { datasourceIds: [id], current: base, instruction: "同时看销售额" }

test("model chart creation, addition and series patches have a single naming field", () => {
    const contract = componentContracts.find(item => item.shape.type.value === "chart")!
    const component = { ...chart, series: modelSeries, fieldLabels }
    for (const [input, valid] of [[component, true], [{ ...component, series }, false]] as const) {
        assert.equal(contract.safeParse(input).success, valid)
        assert.equal(modelOperations.safeParse({ operations: [{ type: "component.add", component: input }] }).success, valid)
        assert.equal(modelOperations.safeParse(patch({ series: input.series, fieldLabels })).success, valid)
    }
    assert.ok(modelOperations.safeParse(patch({ series: [{ field: "gross", mark: null }] })).success)
})

test("renames, replacements and copied charts retain independently saved field names", async () => {
    const saved = workspaceDocumentSchema.parse({ ...multiple, components: [
        { ...chart, series, fieldLabels: [...chart.fieldLabels, { field: "gross", label: "原字段名" }] },
    ] })
    for (const current of [multiple, saved]) {
        const visible = describeForModel(current).components[0]!
        assert.ok(visible.type === "chart")
        assert.deepEqual(visible.series, modelSeries)
        assert.deepEqual(visible.fieldLabels, fieldLabels)
        const replaced = await scriptedDraft(source, { ...task, current }, "replace", (copy) => ({
            ...(copy as object), queries: [{ id: query.id }], title: "新标题",
        }))
        assert.deepEqual(replaced, { ...current, title: "新标题" })
    }
    const renamed = await scriptedDraft(source, { ...task, current: saved }, "replace", (copy) => {
        const visible = copy as typeof saved
        const item = visible.components[0]!
        assert.ok(item.type === "chart")
        item.fieldLabels!.find(entry => entry.field === "gross")!.label = "收入"
        return { ...visible, queries: [{ id: query.id }] }
    })
    const edit = prepareWorkspaceEdit(saved, patch({ fieldLabels: [{ field: "gross", label: "收入" }] }))
    assert.deepEqual(renamed, edit?.document)
    const item = renamed.components[0]!
    assert.ok(item.type === "chart")
    assert.deepEqual(item.series, [{ ...series[0], label: "收入" }])
    assert.deepEqual(item.fieldLabels, [...chart.fieldLabels, { field: "gross", label: "原字段名" }])
    const assistant = new WorkspaceAssistant(source, () => ({
        async request() { return toolCall("propose_workspace", { operations: [{ type: "component.copy", componentId: chart.id }] }) },
    }))
    const copied = assertDraft(await assistant.turn(assistantInput({ ...task, current: saved, instruction: "复制这张图" }), turnOptions))
    const second = copied.components[1]!
    assert.deepEqual(second, { ...saved.components[0], id: second.id, title: second.title })
})

test("a projected second view keeps a private dated legend attached to its original fields", async () => {
    const privateSeries = [{ ...series[0], label: "2025-02-01 销售额" }]
    const current = workspaceDocumentSchema.parse({ ...multiple, components: [{ ...chart, series: privateSeries }] })
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(input) {
            assert.doesNotMatch(JSON.stringify(input), privateDates)
            const { results } = input as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            const visible = (results[0]!.data as typeof current).components[0]!
            return toolCall("propose_workspace", { operations: [
                { type: "component.add", deriveFrom:chart.id, component: { ...visible, id: "view", chartType: "area" } },
                { type: "component.add", component: extra },
            ] })
        },
    }))
    const result = assertDraft(await assistant.turn(assistantInput({ ...task, current }), turnOptions))
    assert.deepEqual(result.components.find(c => c.id === "view"), { ...chart, id: "view", chartType: "area", series: privateSeries })
})

test("A05 a retired series format goes back for correction without changing the chart or exposing its query", async () => {
    let calls = 0
    async function request(raw: unknown) {
        if (++calls === 1) return toolCall("propose_workspace", {
            operations: [{ kind: "formatField", role: "series", targetId: chart.id, field: "gross",
                display: { format: "number", grouping: true } }],
        })
        assert.ok(Reflect.get(raw as object, "validation"))
        assert.doesNotMatch(JSON.stringify((raw as { validation: unknown }).validation), /private-value|SELECT/)
        return { kind: "finish", blocks: [{ kind: "explanation", text: "系列的展示效果没有改变。" }] }
    }
    const assistant = new WorkspaceAssistant(source, () => ({ request }))
    const blocks = await assistant.turn(assistantInput({ ...task, current: multiple }), turnOptions)
    assert.equal(calls, 2)
    assert.ok(blocks[0]?.kind === "text" && blocks[0].modelText && !blocks.some(b => b.kind === "draft"))
})

function assertEditContext(input: unknown, current: typeof base) {
    assert.doesNotMatch(JSON.stringify(input), privateDates)
    const context = input as { purpose?: string; surface?: string; queries?: (typeof query)[] }
    if (context.surface === "edit") {
        assert.equal(context.queries?.[0]?.sql, current.queries[0]!.sql)
        assert.deepEqual(context.queries?.[0]?.parameters, query.parameters)
    }
}

test("series additions compose with style and time while retaining query ownership checks", () => {
    const edit = prepareWorkspaceEdit(projected, patch({ series, appearance: { grid: false }, time: { unit: "month" } }))
    assert.ok(edit)
    const component = { ...chart, series, appearance: { grid: false }, time: { ...chart.time, unit: "month" } }
    const result = workspaceDocumentSchema.parse({ ...multiple, components: [component] })
    assert.ok(matchesEdit(projected, result, edit.target))
    const widened = workspaceDocumentSchema.parse({ ...result, queries: [{ ...withMeasure, parameters:{ p0:"different" } }] })
    assert.ok(!matchesEdit(base, widened, edit.target))
    const shared = workspaceDocumentSchema.parse({ ...base, components: [chart, extra] })
    const changed = workspaceDocumentSchema.parse({ ...result, components: [component, extra] })
    assert.ok(!matchesEdit(shared, changed, edit.target))
})

async function update(current: typeof base, changes: object, read = true) {
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(input, options) {
            if (options.finishMode === "explanation") return unavailableExplanation(input, options)
            assertEditContext(input, current)
            const { results } = input as MockContext
            if (!results.length && read) return toolCall("describe_dataset", { sourceId: id, tableName: "data" })
            return toolCall("propose_workspace", patch(changes))
        },
    }))
    return assistant.turn(assistantInput({ ...task, current }), turnOptions)
}

test("new chart series use a single verified query and preserve per-series settings", async () => {
    const created = await scriptedDraft(source, { instruction: "看销售额与人数", datasourceIds: [id] }, "create", () => ({
        ...multiple, queries: [{ id:query.id,datasourceId:id,sql:withMeasure.sql.replace(" WHERE state = :p0",""),timeAxis:query.timeAxis }], components: [{ ...chart, series: modelSeries, fieldLabels, time: { range: { type: "rolling", unit: "day", count: 30 } } }],
    }), "data")
    assert.equal(created.queries.length, 1)
    const item = created.components[0]
    assert.ok(item?.type === "chart")
    assert.deepEqual(item.series, modelSeries)
    assert.deepEqual(item.fieldLabels, fieldLabels)
    const revised = assertDraft(await update(multiple, { series: [{ field: "gross", mark: "line" }] }, false))
    assert.deepEqual(revised.components[0], { ...chart, series: [{ ...series[0], mark: "line" }] })
    assert.deepEqual(revised.queries, multiple.queries)
    assert.deepEqual(describeVersionChanges(multiple, revised), ["「趋势」调整了系列「gross」的图形"])
    for (const clear of [[], null]) {
        const result = assertDraft(await update(revised, { series: clear }, false))
        assert.deepEqual(result.components[0], chart)
        assert.deepEqual(result.queries, multiple.queries)
        assert.deepEqual(describeVersionChanges(revised, result), ["「趋势」移除指标系列 gross"])
    }
})

test("an added series must use projected fields and preserve the original SQL parameters",async () => {
    assertClarification(await update(base,{ series: modelSeries, fieldLabels }))
    const result = assertDraft(await update(projected,{ series: modelSeries, fieldLabels }))
    assert.deepEqual(result, { ...multiple, components: [{ ...chart, series: modelSeries, fieldLabels }] })
    const description = JSON.stringify(describeVersionChanges(projected,result))
    assert.doesNotMatch(description, privateDates)
    assert.doesNotMatch(description, /private-value/)
})

test("a series-only operation cannot change existing measures, filters, time, limits, source, or another component's read", () => {
    const edit = prepareWorkspaceEdit(projected, patch({ series }))
    assert.ok(edit)
    const matches = (left: typeof base, right: typeof base) => matchesEdit(left, right, edit.target)
    assert.ok(matches(projected, multiple))
    assert.ok(!matches(base, multiple))
    for (const changed of [
        { parameters: {p0:"different"} }, { datasourceId: randomUUID() }, { limit: 30 },
        {sql:withMeasure.sql.replace("COUNT(DISTINCT","COUNT(")},
        {fields:[...withMeasure.fields,"unused"],sql:withMeasure.sql.replace(" FROM",", COUNT(amount) AS unused FROM")},
    ]) {
        const altered = workspaceDocumentSchema.parse({ ...multiple, queries: [{ ...withMeasure, ...changed }] })
        assert.ok(!matches(projected, altered))
    }
    const addOther = (doc: typeof base) => workspaceDocumentSchema.parse({ ...doc, components: [...doc.components, extra] })
    assert.ok(!matches(addOther(base), addOther(multiple)))
    const altered = workspaceDocumentSchema.parse({ ...multiple, components: [{ ...chart, series, time: { unit: "day" } }] })
    assert.ok(!matches(base, altered))
})

test("dimension splitting can only use an explicitly projected dimension", async () => {
    const dimension = workspaceDocumentSchema.parse({...base,queries:[{...query,
        fields:["day","total","region"],sql:query.sql.replace(" FROM",", region FROM").replace(" ORDER BY",", region ORDER BY"),
        annotations:{...query.annotations,dimensions:["day","region"]},
    }]})
    assertClarification(await update(base,{splitBy:"region"}))
    const split = assertDraft(await update(dimension, { splitBy: "region" }))
    assert.deepEqual(split.queries,dimension.queries)
    assert.deepEqual(split.components[0],{...chart,splitBy:"region"})
    const cleared = assertDraft(await update(split,{ splitBy:null },false))
    assert.deepEqual(cleared, dimension)
    assert.match(describeVersionChanges(split,cleared).join(" "),/取消按维度拆分系列/)
    assertClarification(await update(multiple, { splitBy:"region" }))
})

test("an additional series has its own numeric display, and label edits change the visible series name", async () => {
    {
        const assistant = new WorkspaceAssistant(source, () => ({
            async request(input) {
                assertEditContext(input, multiple)
                const context = input as { purpose?: string; surface?: string; groups: { fields: { field: string; ref: string }[] }[] }
                if (context.purpose === "statistic_labels") {
                    assert.equal(Reflect.get(context, "instruction"), "把 gross 名称改成销售额")
                    const gross = context.groups[0]!.fields.find((item) => item.field === "gross")!
                    return toolCall("name_fields", { labels: [{ ref: gross.ref, label: "销售额" }] })
                }
                assert.match(JSON.stringify(input), /"role":"series"/)
                const action = { type: "fields.label", scope: "charts", language: "custom", requirement: "把 gross 名称改成销售额" }
                return toolCall("propose_workspace", { operations: [action] })
            },
        }))
        const [block] = await assistant.turn(assistantInput({ ...task, current: multiple }), turnOptions)
        assert.ok(block?.kind === "draft")
        const item = block.document.components[0]
        assert.ok(item?.type === "chart")
        assert.deepEqual(item.series, [{ ...series[0], label: "销售额" }])
        assert.deepEqual(item.time, chart.time)
        assert.deepEqual(block.document.queries, multiple.queries)
    }
})

test("duplicate detection and repair preserve all series even on a shared query", () => {
    const single = workspaceDocumentSchema.parse({ ...multiple, components: [chart] })
    const added = workspaceDocumentSchema.parse({ ...multiple, components: [chart, { ...chart, series, id: "other" }] })
    assert.deepEqual(prepareWorkspaceEdit(single, { operations: [{ type: "component.add", component: added.components[1] }] })?.document, added)
    const addition = (component: object) => ({ operations: [
        { type: "query.add", query: withMeasure }, { type: "component.add", component },
    ] })
    const result = prepareWorkspaceEdit(null, addition({ ...chart, series }), true)
    assert.ok(result)
    assert.notDeepEqual(result.document, prepareWorkspaceEdit(null, addition(chart), true)?.document)
})
