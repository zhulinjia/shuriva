import assert from "node:assert/strict"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { createApplication } from "../../server/application.js"
import { buildAiMetadata } from "../../server/datasources/ai-metadata.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const table = { id: "rows", type: "table", title: "明细", queryId: "orders" }
const count = { id: "count", type: "count", title: "结果数", queryId: "orders" }
const chart = { id: "chart", type: "chart", title: "趋势", queryId: "orders", chartType: "line", xField: "day", yField: "total" }
const visible = [
    { name: "orders", columns: ["id", "customer", "placed", "amount"] },
    { name: "customers", columns: ["id", "region"] },
]

async function setup(t: TestContext) {
    const { app, directory, createSource, login, storage } = await createFixture(t)
    const cookie = await login()
    const path = join(directory, "business.sqlite")
    const db = new Database(path)
    try {
        db.exec(`
            CREATE TABLE customers (id INTEGER PRIMARY KEY, region TEXT, hidden TEXT);
            CREATE TABLE orders (
                id INTEGER PRIMARY KEY, customer INTEGER REFERENCES customers(id),
                placed DATETIME, amount REAL, hidden_total INTEGER DEFAULT 80001
            );
            INSERT INTO customers VALUES (1, 'East', 'private name'), (2, 'West', 'private name');
            INSERT INTO orders (customer, placed, amount) VALUES
                (1, '2026-01-01 10:00:00', 10), (1, '2026-01-01 15:30:00', 8),
                (2, '2026-01-02 08:45:00', 30), (2, '2026-01-03 08:00:00', 3);
        `)
    } finally {
        db.close()
    }
    const datasourceId = await createSource(cookie, "业务库", path)
    const headers = { ...WRITE_HEADERS, cookie, "x-shuriva-page-info": "1" }
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload, headers })
    const preview = (document: object, componentId = table.id, params = {}, baseline?: object) =>
        post("/api/workspaces/preview", { document, componentId, params, baseline })
    const save = (document: object) => post("/api/workspaces", document)
    const scope = async (revision: number, tables: typeof visible) => {
        const changed = await app.inject({
            method: "PUT", headers, url: `/api/datasources/${datasourceId}/metadata`,
            payload: { revision, aiScope: { mode: "selected", tables }, tables: [], relations: [] },
        })
        assert.equal(changed.statusCode, 200, changed.body)
    }
    await scope(0, visible)
    const base = { id: "orders", datasourceId, table: "orders", limit: 1 }
    const daily = {
        ...base, fields: ["day", "total"], timeBucket: { unit: "day", field: "placed", as: "day" },
        groupBy: ["day"], aggregates: [{ fn: "sum", field: "amount", as: "total" }],
        having: [{ field: "total", operator: "gte", value: "10" }], orderBy: { field: "day", direction: "asc" },
    }
    const draft = (query: object, components: object[] = [table]) => ({ version: 2, title: "订单", queries: [query], components })
    return { app, storage, headers, cookie, createSource, path, base, daily, post, preview, save, scope, draft }
}

test("one daily aggregation powers the chart, paged table and filtered group count before and after save", async (t) => {
    const { app, storage, path, headers, daily, draft, preview, save, post } = await setup(t)
    const control = { id: "buyer", label: "客户", field: "customer", operator: "eq", valueType: "integer" }
    const document = draft(daily, [
        { ...table, pageFilters: [control] }, chart, { ...count, pageFilters: [control] },
    ])
    const first = await preview(document)
    assert.equal(first.statusCode, 200, first.body)
    const filterOptions = [{ field: "day", date: true }]
    const dailyRows = { rows: [{ day: "2026-01-01", total: 18 }], hasMore: true }
    assert.deepEqual(first.json(), { ...dailyRows, filterOptions })
    assert.deepEqual((await preview(document, chart.id)).json(), dailyRows)
    assert.deepEqual((await preview(document, count.id)).json().rows, [{ count: 2 }])
    assert.deepEqual((await preview(document, count.id, { controls: { buyer: 1 } })).json().rows, [{ count: 1 }])
    const next = await preview(document, table.id, { offset: 1 })
    assert.deepEqual(next.json(), { rows: [{ day: "2026-01-02", total: 30 }], hasMore: false, filterOptions })
    const saved = await save(document)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json()
    const url = `/api/workspaces/${id}`
    const opened = await app.inject({ url, headers })
    assert.deepEqual(opened.json().document, workspaceDocumentSchema.parse(document))
    const aliases = new WorkspaceStore(storage).lookupAliases(daily.datasourceId)
    assert.deepEqual(aliases.map(({ alias }) => alias).sort(), ["day", "total"])
    const run = (componentId: string, params = {}) => post(url + "/query", { revision, componentId, params })
    assert.deepEqual((await run(table.id, { offset: 1 })).json(), next.json())
    assert.deepEqual((await run(table.id, { orderBy: { field: "total", direction: "desc" } })).json().rows, next.json().rows)
    assert.deepEqual((await run(chart.id)).json().rows, first.json().rows)
    assert.deepEqual((await run(count.id)).json().rows, [{ count: 2 }])
    assert.deepEqual((await run(table.id, { controls: { buyer: 999 } })).json(), { rows: [], hasMore: false, filterOptions })
    assert.equal((await run(chart.id, { offset: 1 })).statusCode, 400)
    assert.equal((await run(table.id, { orderBy: { field: "amount", direction: "desc" } })).statusCode, 400)
    const changed = new Database(path)
    try {
        changed.exec("ALTER TABLE orders RENAME COLUMN amount TO old_amount; ALTER TABLE orders ADD amount TEXT")
    } finally {
        changed.close()
    }
    assert.equal((await run(chart.id)).statusCode, 400)
    assert.equal((await run(count.id)).statusCode, 400)
})

test("v2 preview, paging and save recheck hidden fields and both endpoints of source-specific relations", async (t) => {
    const { app, headers, path, base, draft, preview, save, post, createSource, cookie, scope } = await setup(t)
    const other = await createSource(cookie, "另一个来源", path)
    const source = await app.inject({ headers, url: `/api/datasources/${base.datasourceId}/schema` })
    const schema = source.json<DatasourceSchema>()
    const relationId = buildAiMetadata(schema, schema.preferences, "sqlite", base.datasourceId).relations[0]?.id
    assert.ok(relationId)
    const lookup = { relationId, fields: [{ field: "region", as: "area" }] }
    const byRegion = draft({ ...base, fields: ["id"], lookup, orderBy: { field: "area", direction: "desc" } })
    assert.equal((await preview(byRegion)).json().rows[0].id, 3)
    const sortById = { orderBy: { field: "id", direction: "asc" } }
    assert.deepEqual((await preview(byRegion, table.id, sortById)).json().rows, [{ id: 1 }])
    const sortedWorkspace = (await save(byRegion)).json()
    const sorted = await post(`/api/workspaces/${sortedWorkspace.id}/query`, {
        revision: sortedWorkspace.revision, componentId: table.id, params: { ...sortById, offset: 1 },
    })
    assert.deepEqual(sorted.json().rows, [{ id: 2 }])
    const query = { ...base, fields: ["area"], lookup, distinct: true, orderBy: { field: "area", direction: "asc" } }
    const document = draft(query, [table, count])
    assert.deepEqual((await preview(document)).json(), { rows: [{ area: "East" }], hasMore: true })
    assert.deepEqual((await preview(document, count.id)).json().rows, [{ count: 2 }])
    const saved = await save(document)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json()
    for (const invalid of [
        { ...query, datasourceId: other },
        { ...query, lookup: { relationId, fields: [{ field: "hidden", as: "area" }] } },
        { ...query, filters: [{ field: "hidden_total", operator: "eq", value: 80001 }] },
        { ...base, fields: ["id"], orderBy: { field: "hidden_total", direction: "asc" } },
        { ...base, fields: ["total"], aggregates: [{ fn: "sum", field: "hidden_total", as: "total" }] },
        { ...base, fields: ["HIDDEN_TOTAL"], aggregates: [{ fn: "count", field: "id", as: "HIDDEN_TOTAL" }] },
    ]) {
        const denied = await preview(draft(invalid))
        assert.equal(denied.statusCode, 400, denied.body)
        assert.doesNotMatch(denied.body, /private name|80001/)
        assert.equal((await save(draft(invalid))).statusCode, 400)
    }
    // Neither an unwrapped query nor a document version change can relax a new binding.
    const hidden = { ...base, fields: ["total"], aggregates: [{ fn: "sum", field: "hidden_total", as: "total" }] }
    const versionOne = { ...draft({ ...base, fields: ["hidden_total"] }), version: 1 }
    for (const attempted of [await post("/api/workspaces/preview", hidden), await preview(versionOne), await save(versionOne)]) {
        assert.equal(attempted.statusCode, 400, attempted.body)
        assert.doesNotMatch(attempted.body, /80001|"rows"/)
    }
    await scope(1, [visible[0]!, { name: "customers", columns: ["region"] }])
    const denied = await preview(document, table.id, { offset: 1 })
    assert.equal(denied.statusCode, 400)
    assert.doesNotMatch(denied.body, /West|rows/)
    assert.equal((await save(document)).statusCode, 400)
    const baseline = { id, revision }
    const next = await post(`/api/workspaces/${id}/query`, { revision, componentId: table.id, params: { offset: 1 } })
    assert.deepEqual(next.json(), { rows: [{ area: "West" }], hasMore: false })
    assert.deepEqual((await preview(document, table.id, { offset: 1 }, baseline)).json(), next.json())
    const edited = draft({ ...query, limit: 2 }, [table, count])
    assert.equal((await preview(edited, table.id, {}, baseline)).statusCode, 400)
    const attempted = await app.inject({ method: "PUT", headers, url: `/api/workspaces/${id}`, payload: { revision, document: edited } })
    assert.equal(attempted.statusCode, 400)
    await scope(2, [{ name: "orders", columns: ["id"] }, visible[1]!])
    assert.equal((await preview(document)).statusCode, 400)
})

test("input filters, result axes, row identities and aggregate conditions use the correct stage", async (t) => {
    const { base, daily, draft, preview, save } = await setup(t)
    const wrongControl = { id: "min", label: "总额", field: "total", operator: "range", valueType: "number" }
    const condition = { field: "total", operator: "gte", value: 10 }
    const row = { id: "row", type: "detail", title: "详情", queryId: "orders", rowFrom: { componentId: table.id, keyField: "id" } }
    for (const [document, componentId] of [
        [draft(daily, [{ ...chart, xField: "total", yField: "day" }]), chart.id],
        [draft(daily, [{ ...table, controls: [wrongControl] }]), table.id],
        [draft(daily, [{ ...count, filters: [condition] }]), count.id],
        [draft({ ...daily, filters: [condition] }), table.id],
        [draft({ ...daily, having: [{ ...condition, value: "not a number" }] }), table.id],
        [draft({ ...daily, having: [{ ...condition, operator: "gt", value: null }] }), table.id],
        [draft({ ...daily, having: [{ ...condition, field: "amount" }] }), table.id],
        [draft({ ...base, fields: ["id"], groupBy: ["id"] }, [table, row]), row.id],
        [draft({ ...base, fields: ["id"], distinct: true }, [table, row]), row.id],
    ] as const) {
        const result = await preview(document, componentId, componentId === row.id ? { rowKey: 1 } : {})
        assert.equal(result.statusCode, 400, result.body)
        assert.equal((await save(document)).statusCode, 400)
    }
})

test("a metadata revision change between validation and execution or commit invalidates the draft", async (t) => {
    const { storage, daily, draft, scope } = await setup(t)
    const document = workspaceDocumentSchema.parse(draft(daily))
    const { sources, workspaces } = createApplication(storage)
    const describe = sources.describe.bind(sources)
    let revision = 1
    t.mock.method(sources, "describe", async (id: string) => {
        const schema = await describe(id)
        await scope(revision++, visible)
        return schema
    })
    try {
        await assert.rejects(workspaces.preview({ document, componentId: table.id }), { code: "conflict" })
        await assert.rejects(workspaces.create(document), { code: "conflict" })
        assert.deepEqual(workspaces.summaries(), [])
    } finally {
        await sources.close()
    }
})

test("a targeted edit rechecks the changed query without widening or invalidating its saved sibling", async (t) => {
    const { app, base, headers, scope, preview, save } = await setup(t)
    const orders = { ...base, fields: ["id"] }
    const history = { ...base, id: "history", fields: ["amount"] }
    const list = { ...orders, id: "list" }
    const detail = { ...orders, id: "detail" }
    const original = {
        version: 2, title: "订单", queries: [orders, history, list, detail],
        components: [
            count, { ...table, queryId: history.id }, { ...table, id: "list", queryId: list.id },
            { type: "detail", id: "detail", title: "详情", queryId: detail.id, rowFrom: { componentId: "list", keyField: "id" } },
        ],
    }
    const saved = await save(original)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json()
    await scope(1, [{ name: "orders", columns: ["id"] }])
    const filtered = { ...count, filters: [{ field: "id", operator: "eq", value: 1 }] }
    const edited = { ...original, components: [filtered, ...original.components.slice(1)] }
    const result = await preview(edited, count.id, {}, { id, revision })
    assert.deepEqual(result.json().rows, [{ count: 1 }])
    const url = `/api/workspaces/${id}`
    const update = (document: object) => app.inject({ method: "PUT", url, headers, payload: { revision, document } })
    const invalid = { ...edited, queries: [orders, { ...history, limit: 2 }, list, detail] }
    assert.equal((await update(invalid)).statusCode, 400)
    const probe = { ...list, filters: [{ field: "amount", operator: "eq", value: 10 }] }
    const linked = { ...edited, queries: [orders, history, probe, detail] }
    const denied = await preview(linked, "detail", { rowKey: 1 }, { id, revision })
    assert.equal(denied.statusCode, 400)
    assert.equal("rows" in denied.json(), false)
    const changed = await update(edited)
    assert.equal(changed.statusCode, 200, changed.body)
    assert.deepEqual(changed.json().document.queries[1], saved.json().document.queries[1])
})
