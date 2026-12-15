import { componentReadKey } from "../../src/app/community/workspaces/runtime/workspace-filter-state.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import type { Datasource, TableInfo } from "../../server/datasources/contracts.js"
import { compileQuery } from "../../server/datasources/query.js"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../shared/schemas/browser-transform.js"
import { TRANSFORM_READ_HEADER } from "../../shared/schemas/transform-access.js"
import { exportRequestSchema } from "../../shared/schemas/workflow.js"
import { querySchema, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { VERSION_DISPLAY_HEADER, VERSION_READ_HEADER } from "../../shared/schemas/workspace-versions.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const root = "/api/workspaces"
const dates = { from: "2026-01-01", to: "2026-01-04" }
const january = { componentId: "period", value: "2026-01-01", chart: { ...dates, unit: "month" } }
const buyer = { componentId: "customer", value: "A" }
const table = {
    type: "table", id: "list", title: "订单", queryId: "list",
    controls: [{ id: "channel", label: "渠道", field: "channel", valueType: "text", operator: "eq" }],
}
const source = { id: "customer", type: "chart", chartType: "bar", queryId: "customer", xField: "buyer", yField: "total", title: "客户", links: ["list", "trend"] }
const period = { ...source, id: "period", title: "日期", queryId: "period", xField: "day" }
const trend = { ...period, id: "trend", queryId: "trend", links: undefined }
const paid = { field: "state", operator: "eq", value: "paid" }
const minimum = { field: "amount", operator: "gte", value: 10 }
const sum = [{ fn: "sum", field: "amount", as: "total" }]

function queries(datasourceId: string) {
    const base = { datasourceId, table: "orders", filters: [paid] }
    const byDay = {
        ...base, fields: ["day", "total"], groupBy: ["day"], timeBucket: { as: "day", field: "placed", unit: "day" }, aggregates: sum,
    }
    const customer = querySchema.parse({ ...base, id: "customer", fields: ["buyer", "total"], groupBy: ["buyer"], aggregates: sum })
    const calendar = querySchema.parse({ ...byDay, id: "period" })
    const totals = querySchema.parse({ ...byDay, id: "trend", filters: [minimum] })
    const list = querySchema.parse({
        ...base, id: "list", fields: ["id", "amount"], filters: [minimum], orderBy: { field: "id", direction: "asc" },
    })
    return { customer, calendar, totals, list }
}

test("draft chart links and source conditions invalidate target reads while cosmetic changes preserve identity", () => {
    const { customer, totals, list } = queries(randomUUID())
    const document = (links?: string[], filters = [paid], title = source.title) => workspaceDocumentSchema.parse({
        version: 2, title: "订单", queries: [{ ...customer, filters }, totals, list], components: [{ ...source, links, title }, trend, table],
    })
    const current = document(source.links)
    for (const id of ["list", "trend", source.id]) {
        const key = componentReadKey(current, id)
        assert.notEqual(componentReadKey(document(), id), key)
        assert.notEqual(componentReadKey(document(source.links, [{ ...paid, value: "cancelled" }]), id), key)
        assert.equal(componentReadKey(document(source.links, [paid], "显示标题"), id), key)
    }
})

async function setup(t: TestContext) {
    const { app, login, createSource, directory } = await createFixture(t)
    const cookie = await login()
    const path = join(directory, "orders.sqlite")
    const db = new Database(path)
    try {
        db.exec(`
            CREATE TABLE orders (id INTEGER PRIMARY KEY, placed DATETIME, amount INTEGER, buyer TEXT, state TEXT, channel TEXT);
            INSERT INTO orders (placed, amount, buyer, state, channel) VALUES
              ('2025-12-31 23:00:00',10,'A','paid','shop'),
              ('2026-01-01 00:00:00',20,'A','paid','web'),
              ('2026-01-01 23:59:59.999',30,'B','paid','web'),
              ('2026-01-02T00:45:00+02:00',40,'A','paid','shop'),
              ('2026-01-04 10:00:00',50,'A','paid','web'),
              ('2026-01-05 00:00:00',60,'B','paid','shop'),
              ('2026-01-06 10:00:00',70,'A','paid','web'),
              ('2026-01-01 00:01:00',99999,'A','cancelled','web'),
              ('2026-01-03 13:00:00',1,'A','paid','web');
        `)
    } finally {
        db.close()
    }
    const datasourceId = await createSource(cookie, "订单", path)
    const { customer, calendar, totals, list } = queries(datasourceId)
    const headers = { ...WRITE_HEADERS, cookie, "x-shuriva-page-info": "1" }
    const post = (url: string, payload: object, extra = {}) => app.inject({ method: "POST", url, payload, headers: { ...headers, ...extra } })
    const document = {
        version: 2, title: "订单", queries: [customer, calendar, totals, list],
        components: [source, period, trend, table, { ...table, id: "separate" }],
    }
    const saved = await post(root, { document, initialDocument: { ...document, title: "原始订单" } })
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    const pathRoot = root + "/" + id
    const url = pathRoot + "/query"
    const request = { componentId: table.id, revision }
    const read = async (link: object, params = {}, componentId = table.id, extra = {}) => {
        const result = await post(url, { revision, componentId, params: { link, ...params } }, extra)
        assert.equal(result.statusCode, 200, result.body)
        return result.json()
    }
    return { app, post, url, pathRoot, read, document, request, headers, id, revision, list, customer, totals, calendar }
}

const row = (id: number) => ({ id, amount: id * 10 })
const page = (...ids: number[]) => ({ rows: ids.map(row), hasMore: false })

test("linked table intersects both fixed filters, table controls and OR groups, pages and concurrent totals in saved or preview mode", async (t) => {
    const { read, post, document } = await setup(t)
    const search = { fields: ["amount"], value: "0" }
    const where = { join: "or", groups: [
        { join: "and", rules: [{ field: "id", operator: "gte", values: [3] }] },
        { join: "and", rules: [{ field: "id", operator: "eq", values: [2] }] },
    ] }
    const params = { controls: { channel: "web" }, table: { search, where, pageSize: 2, sorts: [{ field: "id", direction: "desc" }] } }
    const [first, second, total, a, b, empty] = await Promise.all([
        read(buyer, params), read(buyer, { ...params, offset: 2 }),
        read(buyer, params, table.id, { "x-shuriva-page-info": "total" }),
        read(buyer), read({ ...buyer, value: "B" }), read({ ...buyer, value: "A' OR 1=1 --" }),
    ])
    assert.deepEqual(first, { rows: [row(7), row(5)], hasMore: true })
    assert.deepEqual(second, page(2))
    assert.deepEqual(total, { total: 3 })
    assert.deepEqual(a, page(1, 2, 4, 5, 7))
    assert.deepEqual(b, page(3, 6))
    assert.deepEqual(empty, page())
    const payload = { document, componentId: table.id, params: { ...params, link: buyer } }
    assert.deepEqual((await post(root + "/preview", payload)).json(), first)
    assert.deepEqual((await post(root + "/preview", payload, { "x-shuriva-page-info": "total" })).json(), total)
})

test("linked calendar clips a bucket to the source window, applies target dates and grain independently before grouping", async (t) => {
    const { read } = await setup(t)
    assert.deepEqual(await read(january), page(2, 3, 4, 5))
    const monday = { ...january, value: "2025-12-29", chart: { ...dates, unit: "week" } }
    assert.deepEqual(await read(monday), page(2, 3, 4, 5))
    assert.deepEqual(await read({ componentId: period.id, value: dates.from }), page(2, 3, 4))
    const hour = (h: string) => read({ ...january, value: dates.from + " " + h + ":00:00", chart: { ...dates, unit: "hour" } })
    assert.deepEqual(await hour("22"), page(4))
    assert.deepEqual(await hour("23"), page(3))
    assert.deepEqual(await read(january, { chart: { ...dates, unit: "week" } }, trend.id), {
        rows: [{ day: "2025-12-29", total: 140 }], hasMore: false,
    })
    assert.deepEqual(await read(buyer, { chart: { from: dates.from, to: dates.from } }, trend.id), {
        rows: [{ day: dates.from, total: 60 }], hasMore: false,
    })
})

test("reject unbound, stale, unauthenticated, malformed and historical links and never issue browser script grants", async (t) => {
    const before = process.env.SHURIVA_BROWSER_TRANSFORMS
    process.env.SHURIVA_BROWSER_TRANSFORMS = "1"
    t.after(() => {
        if (before === undefined) delete process.env.SHURIVA_BROWSER_TRANSFORMS
        else process.env.SHURIVA_BROWSER_TRANSFORMS = before
    })
    const { app, post, url, request, pathRoot, read } = await setup(t)
    const valid = { ...request, params: { link: buyer } }
    assert.equal((await app.inject({ method: "POST", url, payload: valid, headers: WRITE_HEADERS })).statusCode, 401)
    assert.equal((await post(url, { ...valid, revision: 999 })).statusCode, 409)
    assert.equal((await post(url, { ...valid, componentId: "separate" })).statusCode, 400)
    assert.equal((await post(pathRoot + "/versions/query", { ...valid, targetRevision: 0 }, {
        [VERSION_DISPLAY_HEADER]: "1", [VERSION_READ_HEADER]: randomUUID(),
    })).statusCode, 400)
    const version = await post(pathRoot + "/versions/preview", { revision: request.revision, targetRevision: 0 }, { [VERSION_DISPLAY_HEADER]: "1" })
    assert.equal(version.statusCode, 200, version.body)
    assert.doesNotMatch(version.body, /"links"/)
    const headers = { [TRANSFORM_READ_HEADER]: "1", [TRANSFORM_HEADER]: TRANSFORM_PROTOCOL }
    assert.ok((await post(url, { ...request, componentId: "separate" }, headers)).json().transformRead)
    assert.ok(!("transformRead" in await read(buyer, {}, table.id, headers)))
    assert.ok(!("transformRead" in (await post(url, { ...request, componentId: source.id }, headers)).json()))
    for (const link of [
        { ...buyer, componentId: "forged" }, { ...buyer, componentId: trend.id }, { ...buyer, field: "channel" },
        { ...buyer, value: null }, { ...buyer, value: true }, { ...buyer, value: 123 }, { ...buyer, value: "a".repeat(4001) },
        { ...buyer, value: "[二进制 · 2 字节]" }, { ...buyer, value: 2 ** 60 }, { ...buyer, chart: dates },
        { ...january, value: "2026-01-03" }, { ...january, value: "2026-02-01" }, { ...january, value: "2026-02-29" },
        { ...january, chart: { unit: "week" } }, { ...january, chart: { unit: "hour" } },
        { ...january, chart: { unit: "hour" }, value: "2026-01-01 24:00:00" },
    ]) {
        const result = await post(url, { ...request, params: { link } })
        assert.equal(result.statusCode, 400, JSON.stringify(link) + result.body)
        assert.doesNotMatch(result.body, /"rows"|99999/)
    }
    assert.ok(!exportRequestSchema.safeParse({ revision: 1, params: valid.params, idempotencyKey: randomUUID() }).success)
})

test("preview and save revalidate both endpoints against the editing scope and all combined filter budgets", async (t) => {
    const { app, post, headers, document, id, revision, pathRoot, list, customer, calendar, totals } = await setup(t)
    const params = {
        link: buyer, controls: { channel: "web" },
        table: { search: { fields: ["id"], value: "2" }, where: {
            join: "and", groups: [{ join: "and", rules: [{ field: "id", operator: "gte", values: [2] }] }],
        } },
    }
    const preview = (conditions: number) => post(root + "/preview", {
        document: { ...document, queries: [customer, calendar, totals, { ...list, filters: Array(conditions).fill(minimum) }] },
        componentId: table.id, params,
    })
    assert.deepEqual((await preview(15)).json(), page(2))
    assert.equal((await preview(16)).statusCode, 400)
    const scope = await app.inject({
        method: "PUT", headers, url: "/api/datasources/" + list.datasourceId + "/metadata",
        payload: { revision: 0, tables: [], relations: [], aiScope: { mode: "selected", tables: [
            { name: list.table, columns: ["id", "amount", "channel", "placed"] },
        ] } },
    })
    assert.equal(scope.statusCode, 200, scope.body)
    const scopedPreview = (draft: object) => post(root + "/preview", {
        document: draft, componentId: table.id, params, baseline: { id, revision },
    })
    assert.deepEqual((await scopedPreview(document)).json(), page(2))
    for (const draft of [
        { ...document, queries: [customer, calendar, totals, { ...list, limit: 10 }] },
        { ...document, queries: [{ ...customer, limit: 10 }, calendar, totals, list] },
    ]) {
        const denied = await scopedPreview(draft)
        assert.equal(denied.statusCode, 400, denied.body)
        assert.doesNotMatch(denied.body, /"rows"|99999/)
        const update = await app.inject({ method: "PUT", url: pathRoot, headers, payload: { document: draft, revision } })
        assert.equal(update.statusCode, 400, update.body)
    }
})

test("only independent links can be persisted, never across sources, multi-hop or through a shared table binding", () => {
    const { customer, totals, list } = queries(randomUUID())
    const draft = { version: 2, title: "订单", queries: [customer, totals, list], components: [source, trend, table] }
    const controls = { type: "count", id: "count", queryId: "list", title: "数量", filtersFrom: { tableId: "list", controlIds: ["channel"] } }
    const detail = { type: "detail", id: "detail", queryId: "list", title: "详情", rowFrom: { componentId: "list", keyField: "id" } }
    const child = { type: "table", id: "child", queryId: "child", title: "子表", rowsFrom: {
        componentId: "list", keyField: "id", childField: "id", keyType: "integer", relationId: randomUUID(), mappingFingerprint: "a".repeat(43),
    } }
    const childQuery = { ...list, id: "child", table: "items" }
    const action = {
        id: "export", version: 1, operation: "file.export", trigger: { componentId: table.id, event: "pageSubmit" },
        bindingFingerprint: "a".repeat(64),
    }
    const valid = (change: object) => workspaceDocumentSchema.safeParse({ ...draft, ...change }).success
    assert.ok(valid({}))
    for (const change of [
        { queries: [customer, totals, { ...list, datasourceId: randomUUID() }] },
        { queries: [customer, totals, { ...list, table: "other" }] },
        { queries: [{ ...customer, having: [{ ...minimum, field: "total" }] }, totals, list] },
        { components: [source, { ...trend, links: ["list"] }, table] },
        { components: [...draft.components, detail] },
        { components: [...draft.components, controls] },
        { components: [...draft.components, child], queries: [...draft.queries, childQuery] },
        { actions: [action] },
    ]) assert.equal(valid(change), false)
})

test("every SQL dialect binds clipped half-open bucket boundaries and the source dimension separately from target filters", () => {
    const id = randomUUID()
    const { list, calendar, customer, totals } = queries(id)
    const tables: TableInfo[] = [{ name: "orders", columns: [
        { name: "id", type: "integer" }, { name: "amount", type: "integer" }, { name: "buyer", type: "text" },
        { name: "placed", type: "timestamp" }, { name: "state", type: "text" },
    ] }]
    const config = { host: "localhost", database: "db", user: "reader", password: "", ssl: false }
    const sources: Datasource[] = [
        { id, name: "SQLite", engine: "sqlite", config: { path: "fixture" } },
        { id, name: "PostgreSQL", engine: "postgresql", config: { ...config, schema: "public", port: 5432 } },
        { id, name: "MySQL", engine: "mysql", config: { ...config, port: 3306 } },
    ]
    for (const source of sources) {
        const time = compileQuery(source, totals, tables, "rows", [], {
            chart: dates, link: { query: calendar, params: { ...january, chart: { ...dates, unit: "quarter" } } },
        })
        assert.deepEqual(time.parameters, [10, "paid", "2026-01-01", "2026-01-05", dates.from, dates.to])
        assert.doesNotMatch(time.sql, /2026|paid/)
        assert.match(time.sql, / >= (?:\?|\$3) AND .* < (?:\?|\$4) AND .* BETWEEN (?:\?|\$5) AND (?:\?|\$6) GROUP BY/)
        const value = "A' OR 1=1 --"
        const selection = compileQuery(source, list, tables, "tableTotal", [], { link: { query: customer, params: { ...buyer, value } } })
        assert.deepEqual(selection.parameters, [10, "paid", value])
        assert.doesNotMatch(selection.sql, /1=1/)
        assert.throws(() => compileQuery(source, list, tables, "count", [], { link: { query: customer, params: buyer } }))
        assert.throws(() => compileQuery(source, list, tables, "rows", [], {
            link: { query: { ...customer, datasourceId: randomUUID() }, params: buyer },
        }))
    }
})
