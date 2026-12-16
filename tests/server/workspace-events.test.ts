import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { workspaceV2DocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { currentTableState, tableReadParams, transition,
    type TableState, type TableStates, type WorkspaceState } from "../../src/app/community/workspaces/runtime/workspace-events.js"
import { componentReadKey } from "../../src/app/community/workspaces/runtime/workspace-filter-state.js"
import { workflowPageParams } from "../../src/app/community/workspaces/runtime/workflow-page.js"

const document: WorkspaceDocument = {
    version: 2, title: "联动", description: "", queries: [],
    components: [{ id: "status", title: "状态", type: "chart", chartType: "bar", xField: "name", yField: "count", queryId: "q", links: ["items"] }],
}
const tables: TableStates<string> = new Map(["items", "children", "other"].map(key => [key, { key, shared: {}, offset: 0 }]))
const bindings = { tables, linkedTables: new Map([["items", { children: ["children"] }]]) }
const initial: WorkspaceState<string> = { tables: new Map([
    ["items", { key: "items", shared: {}, offset: 50, selection: { scope: "a", params: { key: 1 } } }],
    ["children", { key: "children", shared: {}, offset: 50 }],
    ["other", { key: "other", shared: {}, offset: 25 }],
]) }

test("reopening a panel keeps applied table options, offset and parent selection together", () => {
    const apply = (state: WorkspaceState<string>, change: Partial<TableState<string>>) =>
        transition(document, bindings, state, { type: "table", id: "items", change })
    const query = { local: { state: "已支付" }, viewName: "待核对",
        options: { pageSize: 20, search: { fields: ["name"], value: "a" } } }
    const filtered = apply(initial, { query })
    assert.equal(filtered.tables.get("items")?.offset, 0)
    assert.equal(filtered.tables.get("items")?.selection, undefined)
    assert.equal(filtered.tables.get("children")?.offset, 0)
    const selected = apply(apply(filtered, { offset: 20 }), { selection: { scope: "a", params: { key: 21 } } })
    const reopened = currentTableState(tables, selected.tables, "items")
    assert.deepEqual(reopened?.query, query)
    assert.equal(reopened?.offset, 20)
    assert.equal(reopened?.selection?.params.key, 21)
    const rebound = new Map(tables).set("items", { key: "another", shared: {}, offset: 0 })
    assert.deepEqual(currentTableState(rebound, selected.tables, "items"), rebound.get("items"))
})

test("workflows retain the displayed page size without dropping unsupported query conditions", () => {
    const params = { controls: { region: "east" }, offset: 20, orderBy: { field: "id", direction: "asc" as const } }
    assert.deepEqual(workflowPageParams({ ...params, table: { pageSize: 20 } }), { ...params, table: { pageSize: 20 } })
    assert.deepEqual(workflowPageParams({ ...params, table: { pageSize: 20, search: undefined } })?.table, { pageSize: 20 })
    assert.ok(workflowPageParams(params))
    assert.equal(workflowPageParams({ table: { pageSize: 5, search: { fields: ["id"], value: "1" } } }), undefined)
    assert.equal(workflowPageParams({ table: { pageSize: 5, sorts: [params.orderBy] } }), undefined)
    assert.equal(workflowPageParams({ table: { pageSize: 5, where: {
        join: "and", groups: [{ join: "and", rules: [{ field: "id", operator: "isNull" }] }],
    } } }), undefined)
    assert.equal(workflowPageParams({ table: { pageSize: 201 } }), undefined)
    assert.equal(workflowPageParams({ parent: { key: 21 } }), undefined)
    assert.equal(workflowPageParams({ link: { componentId: "chart", value: 1 } }), undefined)
    assert.equal(workflowPageParams({ rowKey: 0 }), undefined)
    assert.equal(workflowPageParams({ search: { field: "name", value: "blue" } }), undefined)
})

test("refresh at the same offset clears selection and a changed binding never reuses a selection", () => {
    const next = transition(document, bindings, initial, { type: "table", id: "items", change: { offset: 50 } })
    assert.equal(next.tables.get("items")?.selection, undefined)
    const rebound = new Map(tables).set("items", { key: "rebound", shared: {}, offset: 0 })
    assert.equal(currentTableState(rebound, initial.tables, "items")?.key, "rebound")
})

test("private point parameters do not change peer pagination or selection", () => {
    const point = { componentId: "status", value: "active" }
    const input = { offset: 50 }
    const child = tableReadParams(input, undefined, point)
    assert.deepEqual(child, { ...input, link: point })
    assert.deepEqual(tableReadParams(input), { offset: 50 })
    assert.deepEqual(tableReadParams(input, { key: 1 }, point), { offset: 50, parent: { key: 1, link: point } })
    assert.equal(initial.tables.get("items")?.selection?.params.key, 1)
})

test("a private view binding only changes that view's read identity", () => {
    const base = { datasourceId: randomUUID(), table: "orders" }
    const chart = { id: "status", title: "状态", type: "chart", chartType: "bar", xField: "name", yField: "n", queryId: "q" } as const
    const before = workspaceV2DocumentSchema.parse({ version: 2, title: "状态", description: "",
        queries: [{ ...base, id: "q", fields: ["name","n"], groupBy: ["name"], aggregates: [{ fn: "count", field: "name", as: "n" }] },
            { ...base, id: "list", fields: ["name"] }],
        components: [chart, { type: "table", title: "列表", queryId: "list", id: "items" }] })
    const after = workspaceV2DocumentSchema.parse({ ...before, queries: [...before.queries, { ...base, id: "own", fields: ["name"] }],
        components: [...before.components, { type: "table", title: "详情", queryId: "own", id: "owned",
            subview: { ownerId: "status", event: "point", mode: "drawer", title: "详情" } }] })
    const changed = { ...after, queries: after.queries.map(q => q.id === "q" ? { ...q, limit: 10 } : q) }
    assert.equal(componentReadKey(before, "items"), componentReadKey(after, "items"))
    assert.equal(componentReadKey(changed, "items"), componentReadKey(after, "items"))
    assert.notEqual(componentReadKey(changed, "owned"), componentReadKey(after, "owned"))
    const reset = transition(after, bindings, initial, { type: "sourceReset", datasourceId: base.datasourceId })
    assert.equal(reset.tables.get("items")?.selection, undefined)
    assert.equal(reset.tables.get("other"), initial.tables.get("other"))
})
