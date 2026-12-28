import { testAccess } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { checkDraft } from "../../server/ai/draft-validation.js"
import { preflightEdit } from "../../server/workspaces/editing/edit-preflight.js"
import { matchesPlan } from "../../server/ai/edit-result.js"
import { compileComposition } from "../../server/workspaces/editing/presentation-plan.js"
import { editPlanSchema, type EditPlan } from "../../server/workspaces/editing/schemas/edit-plan.js"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { redactFilters } from "../../server/ai/workspace-filter-values.js"
import { workspaceOperationsSchema } from "../../server/workspaces/editing/schemas/operations.js"
import { validateWorkspaceBindings } from "../../server/workspaces/runtime-validation.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"

const datasourceId = randomUUID()
const tables = [{ name: "orders", kind: "table" as const, columns: [
    { name: "id", type: "INTEGER", primaryKeyPosition: 1, nullable: false },
    { name: "region", type: "TEXT" }, { name: "amount", type: "INTEGER" },
] }]
const sources = new Map([[datasourceId, { engine: "sqlite" as const, tables, access:testAccess(tables), primaryKeyTables: tables }]])
const rows = {
    datasourceId,
    id: "rows",
    table: "orders",
    fields: ["id", "region", "amount"],
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT id, region, amount FROM orders",identity:"id",
}
const grouped = {
    ...rows, id: "grouped", fields: ["region", "total", "orders"], identity:undefined,sql:"SELECT region, SUM(amount) AS total, COUNT(id) AS orders FROM orders GROUP BY region",
    annotations: { dimensions:["region"],measures: [{ fn: "sum", field: "amount", as: "total" }, { fn: "count", field: "id", as: "orders" }] },
}
const chart = {
    id: "chart", type: "chart", title: "地区销售", queryId: grouped.id,
    chartType: "bar", xField: "region", yField: "total",
}
const original = workspaceDocumentSchema.parse({
    version: 2, title: "订单", queries: [rows, grouped], components: [
        chart,
        { id: "table", type: "table", title: "订单列表", queryId: rows.id },
        { id: "count", type: "count", title: "订单数", queryId: rows.id },
        { id: "metric", type: "metric", title: "订单金额", field: "amount", queryId: rows.id },
        { id: "detail", type: "detail", title: "订单详情", queryId: rows.id },
    ],
})
const region = { field: "region", label: "地区", operator: "eq", valueType: "text" } as const
const pageFilters = { pageFilters: [{ ...region, id: "pageRegion" }] }
const panel = { panel: { id: "ordersPanel", title: "订单信息", mode: "group" } }
const kpi = { kpi: { target: 100 } }
type Aspect = Extract<EditPlan["actions"][number], { kind: "update" }>["aspect"]
const matrix: Record<string, Partial<Record<Aspect, object>>> = {
    table: {
        pageFilters, presentation: panel,
        recordView: { recordView: { kind: "cards", titleField: "region" } },
        form: { form: { keyField: "id", operations: ["update"], updateEntry: "toolbar", fields: [{ field: "region" }] } },
        controls: { controls: [{ ...region, id: "localRegion" }] },
        columns: { columns: [{ field: "amount", label: "金额" }] },
    },
    chart: {
        pageFilters, presentation: panel,
        appearance: { appearance: { labels: true } }, analysis: { analysis: { summary: true } },
        series: { series: [{ field: "orders" }] },
    },
    count: {
        pageFilters, presentation: kpi,
        countFilters: { filters: [{ field: "amount", operator: "gt", value: 0 }] },
    },
    metric: { pageFilters, presentation: kpi },
    detail: { pageFilters, presentation: { sections: [{ title: "订单", fields: [{ field: "amount" }] }] } },
}

function candidate(id: string, changes: object) {
    return {
        ...original,
        components: original.components.map(c => c.id === id ? { ...c, ...changes } : c),
    }
}

function replay(before: typeof original, plan: EditPlan, operations: object[], expected: typeof original) {
    const protectedDraft = redactFilters(before)
    const edit = prepareWorkspaceEdit(protectedDraft.current, { operations }, false, plan)
    assert.ok(edit, "Unable to compile " + JSON.stringify(operations))
    const checked = checkDraft(edit.document, protectedDraft, sources, {},
        undefined, edit.target)
    assert.ok("document" in checked, "issues" in checked ? JSON.stringify(checked.issues) : "")
    const result = checked.document
    assert.deepEqual(result, expected)
    assert.ok(matchesPlan(before, result, plan, workspaceOperationsSchema.parse({ operations }).operations))
}

const patch = (componentId: string, changes: object) => ({ type: "component.update", componentId, changes })

// Construct the expected document independently of the AI operation compiler.
for (const [targetId, changes] of Object.entries(matrix)) {
    const aspects = Object.keys(changes) as Aspect[]
    for (const [index, first] of aspects.entries()) {
        const single = candidate(targetId, changes[first]!)
        test(`${targetId} supports ${first} alone`, () => {
            const plan = editPlanSchema.parse({ actions: [{ kind: "update", targetId, aspect: first }] })
            const result = workspaceDocumentSchema.parse(single)
            assert.equal(preflightEdit(original, plan), undefined)
            replay(original, plan, [patch(targetId, changes[first]!)], result)
            assert.ok(matchesPlan(original, result, plan))
            assert.ok(!matchesPlan(original, original, plan))
        })
        for (const second of aspects.slice(index + 1)) {
            const pair = { ...changes[first], ...changes[second] }
            if ([first, second].includes("analysis") && [first, second].includes("series")) {
                test("single-measure analysis cannot be enabled on a multi-series chart", () => {
                    const parsed = workspaceDocumentSchema.safeParse(candidate(targetId, pair))
                    assert.ok(!parsed.success)
                    assert.ok(parsed.error.issues.some(issue => issue.path.at(-1) === "chartType"))
                })
                continue
            }
            test(`${targetId} supports ${first} and ${second} in either order, only as requested`, () => {
                const result = workspaceDocumentSchema.parse(candidate(targetId, pair))
                const extra = workspaceDocumentSchema.parse(candidate(targetId, { ...pair, layout: { width: "half" } }))
                // Presentation already permits chart appearance. Probe a separate setting.
                const unplanned = aspects.find(aspect => aspect !== first && aspect !== second &&
                    !(aspect === "appearance" && [first, second].includes("presentation")))
                for (const order of [[first, second], [second, first]]) {
                    const plan = editPlanSchema.parse({ actions: order.map(aspect => ({ kind: "update", targetId, aspect })) })
                    assert.equal(preflightEdit(original, plan), undefined)
                    replay(original, plan, order.map(aspect => patch(targetId, changes[aspect]!)), result)
                    replay(original, plan, [patch(targetId, pair)], result)
                    assert.ok(matchesPlan(original, result, plan))
                    assert.ok(!matchesPlan(original, extra, plan), "unplanned resize")
                    if (unplanned) {
                        const unrelated = workspaceDocumentSchema.parse(candidate(targetId, { ...pair, ...changes[unplanned] }))
                        assert.ok(!matchesPlan(original, unrelated, plan), `unplanned ${unplanned}`)
                    }
                    for (const aspect of order) {
                        const partial = workspaceDocumentSchema.parse(candidate(targetId, changes[aspect]!))
                        assert.ok(!matchesPlan(original, partial, plan), `only ${aspect} applied`)
                    }
                }
            })
        }
    }
}

test("switching the original bar to a line and adding a separate pie are independent goals", () => {
    const change = { kind: "changeView", targetId: chart.id, chartType: "line" }
    const add = { kind: "addView", targetId: chart.id, chartType: "pie", position: "after" }
    const line = { ...chart, chartType: change.chartType }
    const pie = { ...chart, id: "pie", title: "地区占比", chartType: add.chartType }
    const rest = original.components.slice(1)
    const result = workspaceDocumentSchema.parse({ ...original, components: [line, pie, ...rest] })
    validateWorkspaceBindings(result, sources)
    for (const actions of [[change, add], [add, change]]) {
        const plan = editPlanSchema.parse({ actions })
        assert.equal(preflightEdit(original, plan), undefined)
        replay(original, plan, actions.map(action => action.kind === "changeView"
            ? patch(chart.id, { chartType: action.chartType })
            : { type: "component.add", component: pie, beforeId: "table" }), result)
        assert.ok(matchesPlan(original, result, plan))
        for (const components of [[line, ...rest], [chart, pie, ...rest]]) {
            assert.ok(!matchesPlan(original, workspaceDocumentSchema.parse({ ...original, components }), plan))
        }
    }
})

test("an explicit page filter can accompany a view change without authorizing unrelated chart changes", () => {
    const change = { kind: "changeView", targetId: chart.id, chartType: "line" }
    const filters = { kind: "update", targetId: chart.id, aspect: "pageFilters" }
    const next = { ...pageFilters, chartType: change.chartType }
    const result = workspaceDocumentSchema.parse(candidate(chart.id, next))
    validateWorkspaceBindings(result, sources)
    for (const actions of [[change, filters], [filters, change]]) {
        const plan = editPlanSchema.parse({ actions })
        assert.equal(preflightEdit(original, plan), undefined)
        replay(original, plan, actions.map(action => patch(chart.id, action.kind === "changeView"
            ? { chartType: change.chartType } : pageFilters)), result)
        assert.ok(matchesPlan(original, result, plan))
        const extra = workspaceDocumentSchema.parse(candidate(chart.id, { ...next, yField: "orders" }))
        assert.ok(!matchesPlan(original, extra, plan))
        assert.ok(!matchesPlan(original, result, editPlanSchema.parse({ actions: [change] })))
    }
})

test("echoing a card title cannot prove that a second presentation change was applied", () => {
    const plan = editPlanSchema.parse({ actions: [
        { kind: "update", targetId: "count", aspect: "presentation" },
        { kind: "update", targetId: "count", aspect: "pageFilters" },
    ] })
    const partial = workspaceDocumentSchema.parse(candidate("count", pageFilters))
    const card = original.components.find(c => c.id === "count")!
    assert.ok(!matchesPlan(original, partial, plan, [
        { type: "component.update", componentId: card.id, changes: { title: card.title, ...pageFilters } },
    ]))
})

test("a shared filter already present on the table requires explicit replay when also adding it to a card", () => {
    const before = workspaceDocumentSchema.parse(candidate("table", pageFilters))
    const result = workspaceDocumentSchema.parse({
        ...before, components: before.components.map(c => c.id === "count" ? { ...c, ...pageFilters } : c),
    })
    validateWorkspaceBindings(before, sources)
    validateWorkspaceBindings(result, sources)
    const plan = editPlanSchema.parse({
        actions: ["table", "count"].map(targetId => ({ kind: "update", targetId, aspect: "pageFilters" })),
    })
    const table = { type: "component.update", componentId: "table", changes: pageFilters } as const
    const card = { type: "component.update", componentId: "count", changes: pageFilters } as const
    assert.equal(preflightEdit(before, plan), undefined)
    replay(before, plan, [table, card], result)
    replay(before, plan, [card, table], result)
    assert.ok(matchesPlan(before, result, plan, [table, card]))
    assert.ok(matchesPlan(before, result, plan, [card, table]))
    assert.ok(!matchesPlan(before, result, plan, [card]))
    assert.ok(!matchesPlan(before, result, plan))
    assert.ok(!matchesPlan(before, result, plan, [{ ...table, componentId: "detail" }, card]))
    assert.ok(!matchesPlan(before, result, plan, [{ ...table, changes: { pageFilters: null } }, card]))
})

test("renaming a count card leaves an incremental path to apply its own filters", () => {
    const title = "正额订单"
    const plan = editPlanSchema.parse({ actions: [
        { kind: "rename", targetId: "count", title },
        { kind: "update", targetId: "count", aspect: "countFilters" },
    ] })
    assert.equal(preflightEdit(original, plan), undefined)
    const prefix = compileComposition(original, plan, sources)
    assert.equal(prefix?.kind, "partial")
    const base = prepareWorkspaceEdit(original, { operations: prefix.operations })
    assert.ok(base?.document.version === 2)
    const changes = matrix.count!.countFilters!
    const pending = [patch("count", changes)]
    const expected = workspaceDocumentSchema.parse(candidate("count", { title, ...changes }))
    const edit = prepareWorkspaceEdit(original, { operations: [...prefix.operations, ...pending] }, false, prefix.pending)
    assert.ok(edit)
    const result = workspaceDocumentSchema.parse(edit.document)
    assert.deepEqual(result, expected)
    validateWorkspaceBindings(result, sources)
    assert.ok(matchesPlan(base.document, result, prefix.pending, workspaceOperationsSchema.parse({ operations: pending }).operations))
})
