import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { workspaceDocumentSchema, workspaceRuntimeParamsSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { currentTableState, tableReadParams, transition,
    type TableState, type TableStates, type WorkspaceState } from "../../src/app/community/workspaces/runtime/workspace-events.js"
import { appliedPageFilters, componentReadKey, pageFilterBindings, tableInteractionKey } from "../../src/app/community/workspaces/runtime/workspace-filter-state.js"
import { workflowPageParams } from "../../src/app/community/workspaces/runtime/workflow-page.js"

const document: WorkspaceDocument = {
    version: 3, title: "组件", description: "", queries: [],
    components: [{ id: "status", title: "状态", type: "chart", chartType: "bar", xField: "name", yField: "count", queryId: "q" }],
}
const tables: TableStates<string> = new Map(["items", "children", "other"].map(key => [key, { key, offset: 0 }]))
const bindings = { tables, linkedTables: new Map([["items", { children: ["children"] }]]) }
const initial: WorkspaceState<string> = { tables: new Map([
    ["items", { key: "items", offset: 50, selection: { scope: "a", params: { key: 1 } } }],
    ["children", { key: "children", offset: 50 }],
    ["other", { key: "other", offset: 25 }],
]) }

test("changed named views replace options and offset together without dropping independent controls", () => {
    const columns = [{ field: "name", order: 0 }]
    const prior = { name: "open", columns, options: { pageSize: 10 } }
    const changed = { ...prior, options: { pageSize: 20 } }
    const local = { state: "ok" }
    const stored: TableStates<string> = new Map([["items", { key: "items", offset: 10,
        views: [prior], query: { viewName: "open", local, options: prior.options } }]])
    const current = currentTableState(new Map([["items", { key: "items", offset: 0, views: [changed] }]]), stored, "items")
    assert.equal(current?.offset, 0)
    assert.deepEqual(current?.query, { viewName: "open", local, options: changed.options })
    assert.equal(currentTableState(tables, stored, "items")?.query?.viewName, undefined)
})

test("reopening a panel keeps applied table options, offset and parent selection together", () => {
    const apply = (state: WorkspaceState<string>, change: Partial<TableState<string>>) =>
        transition(document, bindings, state, { type: "table", id: "items", change })
    const query = { local: { state: "已支付" }, viewName: "待核对",
        options: { pageSize: 20, search: { fields: ["name"], value: "a" } } }
    const filtered = apply(initial, { query })
    assert.equal(filtered.tables.get("items")?.offset, 0)
    assert.equal(filtered.tables.get("items")?.selection, undefined)
    assert.equal(filtered.tables.get("children")?.offset, 0)
    assert.equal(apply(filtered, { query: structuredClone(query) }), filtered)
    assert.notEqual(apply(filtered, { query: { ...query, local: {} } }), filtered)
    const selected = apply(apply(filtered, { offset: 20 }), { selection: { scope: "a", params: { key: 21 } } })
    const reset = apply(selected, { query: structuredClone(query) })
    assert.equal(reset.tables.get("items")?.selection, undefined)
    assert.equal(reset.tables.get("items")?.offset, 0)
    const reopened = currentTableState(tables, selected.tables, "items")
    assert.deepEqual(reopened?.query, query)
    assert.equal(reopened?.offset, 20)
    assert.equal(reopened?.selection?.params.key, 21)
    const rebound = new Map(tables).set("items", { key: "another", offset: 0 })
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
    assert.equal(workspaceRuntimeParamsSchema.safeParse({ search: { field: "name", value: "blue" } }).success, false)
})

test("refresh at the same offset clears selection and a changed binding never reuses a selection", () => {
    const next = transition(document, bindings, initial, { type: "table", id: "items", change: { offset: 50 } })
    assert.equal(next.tables.get("items")?.selection, undefined)
    const rebound = new Map(tables).set("items", { key: "rebound", offset: 0 })
    assert.equal(currentTableState(rebound, initial.tables, "items")?.key, "rebound")
})

test("private point parameters do not change peer pagination or selection", () => {
    const point = { componentId: "status", value: "active" }
    const input = { offset: 50 }
    const child = tableReadParams(input, undefined, point)
    assert.deepEqual(child, { ...input, link: point })
    assert.deepEqual(tableReadParams(input), { offset: 50 })
    assert.deepEqual(tableReadParams(input, { key: 1 }), { offset: 50, parent: { key: 1 } })
    assert.equal(workspaceRuntimeParamsSchema.safeParse({ parent: { key: 1, link: point } }).success, false)
    assert.equal(initial.tables.get("items")?.selection?.params.key, 1)
})

test("a private view binding only changes that view's read identity", () => {
    const base = { datasourceId: randomUUID(), table: "orders", sql: "SELECT name FROM orders", operation: { id: "data.query", version: 2 } }
    const chart = { id: "status", title: "状态", type: "chart", chartType: "bar", xField: "name", yField: "n", queryId: "q" } as const
    const before = workspaceDocumentSchema.parse({ version: 3, title: "状态", description: "",
        queries: [{ ...base, id: "q", fields: ["name", "n"], sql: "SELECT name, COUNT(name) AS n FROM orders GROUP BY name", annotations: { dimensions: ["name"], measures: [{ fn: "count", field: "name", as: "n" }] } },
            { ...base, id: "list", fields: ["name"] }],
        components: [chart, { type: "table", title: "列表", queryId: "list", id: "items" }] })
    const after = workspaceDocumentSchema.parse({ ...before, queries: [...before.queries, { ...base, id: "own", fields: ["name"] }],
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

test("a private count edit invalidates its read without resetting page controls or reusing them on a new binding", () => {
    const query = {
        id: "orders",
        table: "orders",
        datasourceId: randomUUID(),
        fields: ["store", "state"],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT store, state FROM orders",
    }
    const control = { id: "shop", field: "store", operator: "eq", valueType: "text", label: "门店", defaultValue: "江北" }
    const card = { id: "card", queryId: "orders", type: "count", title: "统计", pageFilters: [control] }
    const table = { id: "table", queryId: "orders", type: "table", title: "订单", pageFilters: [control] }
    const make = (components: object[], source = query) =>
        workspaceDocumentSchema.parse({ version: 3, title: "订单", queries: [source], components })
    const base = make([table, card])
    const revised = make([{ ...card, filters: [{ field: "state", operator: "eq", value: "待付款" }] }, table])
    const key = pageFilterBindings(base).filterKeys.get("shop")
    assert.equal(pageFilterBindings(revised).filterKeys.get("shop"), key)
    assert.notEqual(componentReadKey(base, "card"), componentReadKey(revised, "card"))
    assert.equal(componentReadKey(base, "table"), componentReadKey(revised, "table"))
    assert.equal(tableInteractionKey(base, "table"), tableInteractionKey(revised, "table"))
    assert.notEqual(tableInteractionKey(base, "table"), tableInteractionKey(make([table]), "table"))
    for (const changed of [
        make([table, card], { ...query, datasourceId: randomUUID() }),
        make([table, card], { ...query, table: "returns" }),
        make([table, { ...card, pageFilters: [{ ...control, field: "state" }] }]),
        make([table]),
    ]) assert.notEqual(pageFilterBindings(changed).filterKeys.get("shop"), key)
})

test("a label edit preserves page state, and each changed receiver resets only its own filter", () => {
    const query = {
        id: "q",
        table: "orders",
        datasourceId: randomUUID(),
        fields: ["region", "name", "state"],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT region, name, state FROM orders",
    }
    const make = (label: string, field: string) => workspaceDocumentSchema.parse({
        version: 3, title: "订单", queries: [query], components: [
            { id: "list", type: "table", title: "列表", queryId: "q", pageFilters: [
                { id: "shop", field: "region", label, defaultValue: "北", operator: "eq", valueType: "text" },
            ] },
            { id: "card", type: "count", title: "计数", queryId: "q", pageFilters: [
                { id: "other", field, label: "状态", defaultValue: "open", operator: "eq", valueType: "text" },
            ] },
        ],
    })
    const base = make("门店", "state")
    const renamed = make("分店", "state")
    const saved = { keys: pageFilterBindings(base).filterKeys, values: { shop: "南", other: "paid" } }
    assert.equal(componentReadKey(renamed, "list"), componentReadKey(base, "list"))
    assert.equal(tableInteractionKey(base, "list"), tableInteractionKey(make("分店", "name"), "list"))
    assert.deepEqual(appliedPageFilters(pageFilterBindings(renamed), saved), saved.values)
    const rebound = pageFilterBindings(make("分店", "name"))
    assert.deepEqual(appliedPageFilters(rebound, saved), { shop: "南", other: "open" })
    assert.deepEqual(appliedPageFilters(rebound, { ...saved, values: {} }), { other: "open" })
    const current = appliedPageFilters(rebound, saved)
    const apply = { type: "filters", keys: rebound.filterKeys, previous: current, values: current } as const
    const committed = transition(base, bindings, { ...initial, filters: saved }, apply)
    assert.equal(transition(base, bindings, committed, apply), committed)
    assert.deepEqual(appliedPageFilters(pageFilterBindings(base), committed.filters), { shop: "南", other: "open" })
})
