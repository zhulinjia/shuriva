import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { mergeInsertion } from "../../server/workspaces/editing/insertion.js"
import { matchesEdit } from "../../server/workspaces/editing/operations.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"

const datasourceId = randomUUID()
const query = {
    id: "q",
    datasourceId,
    table: "orders",
    fields: ["id", "state", "name"],
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT id, state, name FROM orders",
    identity: "id",
}
const table = { id: "list", type: "table", title: "订单", queryId: query.id }
const detail = {
    id: "detail", type: "detail", title: "订单详情", queryId: query.id,
    rowFrom: { componentId: table.id, keyField: "id" },
}
const control = { id: "state", field: "state", label: "状态", operator: "eq", valueType: "text" }
const page = { ...control, id: "region", label: "地区" }
const panel = { id: "review", title: "核对订单", mode: "drawer", tab: "当前" }
const count = {
    id: "count", type: "count", title: "订单数量", queryId: query.id,
    pageFilters: [page], kpi: { target: 25 },
}
const metric = { id: "metric", type: "metric", title: "订单编号", field: "id", queryId: query.id, kpi: { target: 15 } }
const document = (components: object[]) => workspaceDocumentSchema.parse({
    version: 2, title: "订单", queries: [query], components,
})
const add = (component: object) => ({ type: "component.add", component })
const addQuery = { type: "query.add", query }

test("self-contained start and end insertions remap row details even when all saved IDs collide", () => {
    const original = document([table, detail])
    const baseline = structuredClone(original)
    for (const placement of ["start", "end"] as const) {
        for (const restricted of [false, true]) {
            const operations = [addQuery, add(table), add(detail)]
            const edit = prepareWorkspaceEdit(restricted ? null : original, { operations, placement }, restricted)
            assert.ok(edit?.insertion)
            assert.ok(matchesEdit(edit.insertion.base, edit.document, edit.target))
            const copy = structuredClone(edit.document)
            const merged = mergeInsertion(original, edit.document, edit.insertion.placement)
            assert.equal(merged?.version, 2)
            const rows = merged.components.slice(placement === "start" ? 0 : 2, placement === "start" ? 2 : 4)
            const [parent, drawer] = rows
            assert.ok(parent?.type === "table" && drawer?.type === "detail")
            assert.notEqual(parent.id, table.id)
            assert.notEqual(drawer.id, detail.id)
            assert.notEqual(parent.queryId, query.id)
            assert.equal(parent.queryId, merged.queries[1]?.id)
            assert.equal(drawer.queryId, parent.queryId)
            assert.deepEqual(drawer.rowFrom, { componentId: parent.id, keyField: "id" })
            assert.deepEqual(merged.components.filter(c => !rows.includes(c)), baseline.components)
            assert.deepEqual(merged.queries[0], baseline.queries[0])
            assert.deepEqual(original, baseline)
            assert.deepEqual(edit.document, copy)
        }
    }
})

test("inserted panels, shared page filters and KPI settings stay local without changing unrelated IDs", () => {
    const first = { ...table, panel, controls: [control], pageFilters: [page] }
    const second = { ...table, id: "archive", panel: { ...panel, tab: "历史" }, pageFilters: [{ ...page, field: "name" }] }
    const batch = document([first, second, count, metric])
    for (const collides of [false, true]) {
        const original = collides ? document([{
            ...first, panel: { ...panel, title: "已有抽屉" }, pageFilters: [{ ...page, label: "已有筛选" }],
        }]) : document([{ ...table, id: "other" }])
        const merged = mergeInsertion(original, batch, "end")
        assert.equal(merged?.version, 2)
        const [saved, list, archive, total, indicator] = merged.components
        assert.deepEqual(saved, original.components[0])
        assert.ok(list?.type === "table" && archive?.type === "table" && total?.type === "count" && indicator?.type === "metric")
        const panelId = list.panel?.id
        const filterId = list.pageFilters?.[0]?.id
        assert.ok(panelId && filterId)
        assert.equal(panelId !== panel.id, collides)
        assert.equal(filterId !== page.id, collides)
        assert.equal(archive.panel?.id, panelId)
        assert.equal(archive.panel?.tab, "历史")
        assert.deepEqual(archive.pageFilters, [{ ...page, id: filterId, field: "name" }])
        assert.deepEqual(total.kpi, count.kpi)
        assert.deepEqual(indicator.kpi, metric.kpi)
        assert.deepEqual(total.pageFilters, list.pageFilters)
        assert.deepEqual(list.controls, [control])
    }
})

test("external references cannot capture existing tables or queries even when the union would validate", () => {
    const original = workspaceDocumentSchema.parse({
        version: 2, title: "原工作台", queries: [{ ...query, id: "outsideQuery" }],
        components: [{ ...table, id: "outside", queryId: "outsideQuery", controls: [control], panel: { ...panel, id: "outsidePanel" } }],
    })
    const local = document([{ ...table, controls: [control], panel }, detail, count, metric])
    for (const target of ["detail", "count", "metric", "table"]) {
        const malicious = structuredClone(local)
        const item = malicious.components.find(component => component.type === target)!
        if (item.type === "detail") item.rowFrom!.componentId = "outside"
        if (item.type === "table" || item.type === "count" || item.type === "metric") item.queryId = "outsideQuery"
        assert.equal(mergeInsertion(original, malicious, "end"), undefined)
    }
    const externalDetail = { ...detail, rowFrom: { ...detail.rowFrom, componentId: "outside" } }
    const operations = [addQuery, add(table), add(externalDetail)]
    for (const placement of ["start", "end"]) {
        assert.equal(prepareWorkspaceEdit(original, { operations, placement }, true), undefined)
    }
})

test("inserting a chart with a sibling table keeps its row drawer private to the new table", () => {
    const grouped = {
        ...query, id: "grouped", fields: ["state", "n"], sql: "SELECT state, COUNT(id) AS n FROM orders GROUP BY state",
        annotations: { dimensions: ["state"], measures: [{ fn: "count", field: "id", as: "n" }] }, identity: undefined,
    }
    const chart = { id: "chart", title: "按状态统计", type: "chart", queryId: grouped.id,
        chartType: "bar", xField: "state", yField: "n" }
    const batch = workspaceDocumentSchema.parse({
        version: 2, title: "统计与列表", queries: [query, grouped], components: [chart, table, detail],
    })
    const merged = mergeInsertion(batch, batch, "start")
    assert.equal(merged?.version, 2)
    const [added, list, drawer] = merged.components
    assert.ok(added?.type === "chart" && list?.type === "table" && drawer?.type === "detail")
    assert.notEqual(list.id, table.id)
    assert.notEqual(added.queryId, grouped.id)
    assert.equal(drawer.rowFrom?.componentId, list.id)
    for (const retired of [
        { ...chart, links: [table.id] },
        { ...count, filtersFrom: { tableId: table.id, controlIds: [control.id] } },
        { ...metric, kpi: { target: 15, openPanel: panel.id } },
    ]) {
        const components: object[] = [retired, { ...table, controls: [control], panel }]
        if (retired.type !== "chart") components.push(chart)
        assert.equal(workspaceDocumentSchema.safeParse({ ...batch, components }).success, false)
    }
})

test("remapping shared IDs never bypasses combined page-control limits", () => {
    const original = document([{ ...table, pageFilters: [page] }])
    const controls = [page, ...Array.from({ length: 7 }, (_, i) => ({ ...page, id: "filter" + i }))]
    const batch = document([{ ...table, pageFilters: controls }])
    assert.equal(mergeInsertion(original, batch, "start"), undefined)
})
