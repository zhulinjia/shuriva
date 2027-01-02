import { randomUUID } from "node:crypto"
import assert from "node:assert/strict"
import test from "node:test"
import { validViewInheritance } from "../../server/ai/edit-result.js"
import { workspaceOperationsSchema } from "../../server/workspaces/editing/schemas/operations.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"

const before = workspaceDocumentSchema.parse({
    version: 3, title: "图表",
    queries: [{
        id: "q",
        datasourceId: randomUUID(),
        table: "data",
        fields: ["date", "n"], identity: "date",
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT \"date\", n FROM data",
    }],
    components: [
        { id: "line", type: "chart", title: "趋势", queryId: "q", chartType: "line", xField: "date", yField: "n" },
        { id: "table", type: "table", title: "明细", queryId: "q" },
    ],
})
const line = { ...before.components[0]!, analysis: { warning: 47, target: 12 } }
const fixed = { type: "fixed", from: "2026-01-11", to: "2026-01-16" }
const table = { ...before.components[1]!, period: { field: "date", range: fixed } }
const source = workspaceDocumentSchema.parse({ ...before, components: [line, table] })
const plan = { actions: [{ kind: "addView" as const, targetId: "line", chartType: "bar" as const }] }
const changedQuery = { ...before.queries[0], sql: "SELECT date, n FROM data WHERE n > 0" }
const additions = (...components: object[]) => workspaceOperationsSchema.parse({
    operations: components.map(component => ({ type: "component.add", component })),
}).operations

test("inherited chart thresholds stay on the original query, axes and warning direction", () => {
    const view = { ...line, id: "next", chartType: "bar" }
    const accepts = (patch: object, query: object = before.queries[0]!) => validViewInheritance(source,
        workspaceDocumentSchema.parse({ ...source, queries: [query], components: [table, line, { ...view, ...patch }],
            layout: { type: "container", id: "root", direction: "horizontal", children: [table, line, view].map(item =>
                ({ type: "component", componentId: item.id, weight: item.id === view.id ? 2 : 1 })) } }), plan, additions(view))
    assert.ok(accepts({ title: "新标题" }))
    assert.equal(accepts({}, changedQuery), false)
    assert.equal(accepts({ xField: "n", yField: "date" }), false)
    for (const warningOperator of ["gt", "lt"]) {
        const changed = accepts({ analysis: { ...line.analysis, warningOperator } })
        assert.equal(changed, warningOperator === "lt")
    }
})

test("equal thresholds on distinct axes do not bind one new chart to both old charts", () => {
    const reversed = { ...line, id: "reversed", xField: "n", yField: "date" }
    const current = workspaceDocumentSchema.parse({ ...source, components: [line, reversed] })
    const views = [line, reversed].map((chart, i) => ({ ...chart, id: "next" + i, chartType: "bar" }))
    const document = workspaceDocumentSchema.parse({ ...current, components: [...current.components, ...views] })
    const actions = [...plan.actions, { ...plan.actions[0]!, targetId: reversed.id }]
    assert.ok(validViewInheritance(current, document, { actions }, additions(...views)))
})

test("a private fixed range cannot follow a table view to an unrelated source", () => {
    const tablePlan = { actions: [{ ...plan.actions[0]!, targetId: "table" }] }
    const view = { ...line, id: "next", queryId: "new", chartType: "bar", period: table.period, analysis: undefined }
    const accepts = (query: object) => validViewInheritance(source, workspaceDocumentSchema.parse({
        ...source, queries: [...source.queries, { ...source.queries[0], id: "new", ...query }],
        components: [table, line, view],
    }), tablePlan, additions(view))
    assert.ok(accepts({}))
    assert.equal(accepts({ datasourceId: randomUUID() }), false)
    assert.equal(accepts({ table: "another" }), false)
})
