import { readableField } from "../fixtures/native-query.js"
import { componentReadKey, tableInteractionKey } from "../../src/app/community/workspaces/runtime/workspace-filter-state.js"
import { validateWorkspaceBindings } from "../../server/workspaces/runtime-validation.js"
import { changedBindingQueries } from "../../server/workspaces/bindings.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import type { Datasource, TableInfo } from "../../server/datasources/contracts.js"
import { compileQuery, type QueryRelation } from "../../server/datasources/query.js"
import { resolveRowsRelation } from "../../server/datasources/related-rows.js"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../shared/schemas/browser-transform.js"
import { TRANSFORM_READ_HEADER } from "../../shared/schemas/transform-access.js"
import { exportRequestSchema } from "../../shared/schemas/workflow.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { querySchema, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { VERSION_READ_HEADER } from "../../shared/schemas/workspace-versions.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const root = "/api/workspaces"
const dates = { range: { type: "fixed", from: "2026-01-01", to: "2026-01-04" } } as const
const january = { componentId: "period", value: "2026-01-01", chart: { ...dates, unit: "month" } } as const
const buyer = { componentId: "customer", value: "A" }
const table = {
    type: "table", id: "list", title: "订单", queryId: "list",
    controls: [{ id: "channel", label: "渠道", field: "channel", valueType: "text", operator: "eq" }],
}
const source = { id: "customer", type: "chart", chartType: "bar", queryId: "customer", xField: "buyer", yField: "total", title: "客户" }
const period = { ...source, id: "period", title: "日期", queryId: "period", xField: "day" }
const trend = { ...period, id: "trend", queryId: "trend" }
const view = (ownerId = source.id) => ({ ownerId, event: "point", mode: "drawer", title: "订单明细" })
const paid = { field: "state", operator: "eq", value: "paid" }
const minimum = { field: "amount", operator: "gte", value: 10 }
const sum = [{ fn: "sum", field: "amount", as: "total" }]

function queries(datasourceId: string) {
    const base = { datasourceId, operation: queryOperation, table: "orders" }
    const byDay = {
        ...base, fields: ["day", "total"], inputs: ["placed", "state", "amount", "channel"],
        sql: "SELECT DATE(placed) AS day, SUM(amount) AS total FROM orders WHERE state = :state GROUP BY DATE(placed)", parameters: { state: paid.value },
        annotations: { dimensions: ["day"], measures: sum }, timeAxis: { as: "day", field: "placed", unit: "day" },
    }
    const customer = querySchema.parse({ ...base, id: "customer", fields: ["buyer", "total"], inputs: ["state", "channel", "amount"],
        sql: "SELECT buyer, SUM(amount) AS total FROM orders WHERE state = :state GROUP BY buyer", parameters: { state: paid.value },
        annotations: { dimensions: ["buyer"], measures: sum } })
    const calendar = querySchema.parse({ ...byDay, id: "period" })
    const totals = querySchema.parse({ ...byDay, id: "trend", parameters: { minimum: minimum.value },
        sql: byDay.sql.replace("state = :state", "amount >= :minimum") })
    const list = querySchema.parse({
        ...base, id: "list", fields: ["id", "amount"], inputs: ["amount", "channel"],
        identity: "id", sql: "SELECT id, amount FROM orders WHERE amount >= :minimum ORDER BY id", parameters: { minimum: minimum.value },
    })
    return { customer, calendar, totals, list }
}

test("only a chart opening its own point detail needs an exactly comparable dimension", () => {
    const id = randomUUID()
    const { customer, list } = queries(id)
    const check = (type: string, inspect: boolean) => {
        const tables = [{ name: "orders", columns: [
            { name: "buyer", type }, { name: "amount", type: "integer" }, { name: "id", type: "integer", primaryKeyPosition: 1 },
            { name: "state", type: "text" }, { name: "channel", type: "text" },
        ] }]
        const document = workspaceDocumentSchema.parse({ version: 3, title: "订单", queries: [customer, list],
            components: [source, inspect ? { ...table, subview: view() } : table] })
        validateWorkspaceBindings(document, new Map([[id, { engine: "sqlite", tables, primaryKeyTables: tables }]]))
    }
    for (const scalar of ["TEXT", "INTEGER", "DATETIME", "UUID"]) check(scalar, true)
    for (const type of ["JSON", "BLOB"]) {
        check(type, false)
        assert.throws(() => check(type, true), { reason: "workspace_invalid_chart_binding" })
    }
})

test("owner predicates invalidate only the private reads, independent lists keep their state", () => {
    const { customer, totals, list } = queries(randomUUID())
    const document = (state = paid.value) => workspaceDocumentSchema.parse({
        version: 3, title: "订单", queries: [{ ...customer, parameters: { state } }, totals, list],
        components: [source, { ...trend, subview: view() }, table],
    })
    const previous = document()
    const changed = document("cancelled")
    assert.equal(tableInteractionKey(previous, table.id), tableInteractionKey(changed, table.id))
    for (const id of [trend.id, source.id]) assert.notEqual(componentReadKey(previous, id), componentReadKey(changed, id))
})

async function setup(t: TestContext, owner = source.id) {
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
              ('${new Date(2026, 0, 1, 22, 45).toISOString()}',40,'A','paid','shop'),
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
        version: 3, title: "订单", queries: [customer, calendar, totals, list, { ...list, id: "public" }],
        components: [source, period, { ...trend, subview: view(owner) }, { ...table, subview: view(owner) },
            { ...table, id: "separate", queryId: "public" }],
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
const page = (...ids: number[]) => ({ rows: ids.map(row), hasMore: false, defaultSorts: [{ field: "id", direction: "asc" }] })

test("private table intersects both fixed filters, table controls and OR groups, pages and concurrent totals in saved or preview mode", async (t) => {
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
    assert.deepEqual(first, { rows: [row(7), row(5)], hasMore: true, defaultSorts: [{ field: "id", direction: "asc" }] })
    assert.deepEqual(second, page(2))
    assert.deepEqual(total, { total: 3 })
    assert.deepEqual(a, page(1, 2, 4, 5, 7))
    assert.deepEqual(b, page(3, 6))
    assert.deepEqual(empty, page())
    const payload = { document, componentId: table.id, params: { ...params, link: buyer } }
    assert.deepEqual((await post(root + "/preview", payload)).json(), first)
    assert.deepEqual((await post(root + "/preview", payload, { "x-shuriva-page-info": "total" })).json(), total)
})

test("saved chart details reject transient condition arrays and retain fixed SQL", async t => {
    const { post, document, list } = await setup(t)
    const detail = { id: "detail", queryId: list.id, title: "详情", type: "detail", rowFrom: { componentId: table.id, keyField: "id" } }
    const save = (legacy: boolean, owner: string) => post(root, {
        ...document, queries: document.queries.map(q => q.id === list.id && legacy ? { ...list, filters: [minimum] } : q),
        components: [...document.components.map(c => c.id === table.id ?
            { ...table, subview: view(owner), controls: undefined } : c), detail],
    })
    for (const owner of [period.id, source.id]) {
        const accepted = await save(false, owner)
        assert.equal(accepted.statusCode, 201, accepted.body)
        assert.equal((await save(true, owner)).statusCode, 400)
    }
})

test("chart page controls constrain private metrics, counts and row details", async t => {
    const { post, document, list } = await setup(t)
    const scope = { ...source, pageFilters: table.controls }
    const count = { id: "direct", title: "总笔数", type: "count", queryId: "direct", subview: view() }
    const owned = { ...count, id: "owned", queryId: "owned", filters: [{ ...minimum, operator: "lt", value: 70 }] }
    const metric = { id: "amount", title: "总金额", type: "metric", queryId: "sum", field: "total", subview: view() }
    const detail = { id: "detail", title: "订单详情", type: "detail", queryId: list.id,
        rowFrom: { componentId: table.id, keyField: "id" } }
    const draft = {
        ...document, queries: [...document.queries, { ...list, id: count.queryId }, { ...list, id: owned.queryId },
             { ...list, id: "sum", fields: ["total"], sql: "SELECT SUM(amount) AS total FROM orders WHERE amount >= :minimum",
                identity: undefined, annotations: { measures: sum }, orderBy: undefined }],
        components: [scope, ...document.components.slice(1), count, owned, metric, detail],
    }
    const saved = await post(root, draft)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    const url = root + "/" + id + "/query"
    const web = { ...buyer, controls: { channel: "web" } }
    const read = (componentId: string, params: object) => post(url, { revision, componentId, params })
    for (const [componentId, params, expected] of [
        [table.id, { link: web }, page(2, 5, 7)],
        [metric.id, { link: web }, { rows: [{ total: 140 }] }],
        [count.id, { link: web }, { rows: [{ count: 3 }] }],
        [owned.id, { link: web }, { rows: [{ count: 2 }] }],
        [detail.id, { link: web, rowKey: 1 }, { rows: [] }],
        [detail.id, { link: web, rowKey: 2 }, { rows: [row(2)] }],
    ] as const) {
        const result = await read(componentId, params)
        assert.equal(result.statusCode, 200, result.body)
        assert.deepEqual(result.json(), expected)
        const preview = await post(root + "/preview", { document: draft, componentId, params })
        assert.equal(preview.statusCode, 200, preview.body)
        assert.deepEqual(preview.json(), expected)
    }
    for (const [componentId, params] of [
        [metric.id, { link: january }],
        [owned.id, { link: january }],
        [owned.id, { link: web, controls: { channel: "shop" } }],
        [owned.id, { link: { ...buyer, controls: { buyer: "A" } } }],
        [count.id, { link: { ...buyer, controls: { channel: { from: "a" } } } }],
        [table.id, { link: { ...january, controls: { channel: "shop" } } }],
        [table.id, { parent: { key: 2, link: buyer } }],
    ] as const) {
        const result = await read(componentId, params)
        assert.equal(result.statusCode, 400, result.body)
        assert.doesNotMatch(result.body, /"rows"/)
    }
})

test("saving private views accounts for chart page ranges, target controls and the count's own predicates", async t => {
    const { post, list, customer } = await setup(t)
    const chart = { ...source, pageFilters: [
        { id: "amount", field: "amount", label: "金额", operator: "range", valueType: "integer" },
    ] }
    const count = { id: "count", title: "笔数", type: "count", queryId: list.id, subview: view(),
        filters: [minimum, { field: "channel", operator: "eq", value: "web" }] }
    const save = (withCount: boolean) => post(root, {
        version: 3, title: "预算", components: [chart, withCount ? count : { ...table, subview: view() }],
        queries: [customer, list],
    })
    for (const withCount of [false, true]) {
        const accepted = await save(withCount)
        assert.equal(accepted.statusCode, 201, accepted.body)
        const { id, revision } = accepted.json<{ id: string; revision: number }>()
        const read = await post(root + "/" + id + "/query", { revision, componentId: withCount ? count.id : table.id,
            params: { controls: withCount ? undefined : { channel: "web" }, link: { ...buyer, controls: { amount: { from: 20, to: 50 } } } } })
        assert.equal(read.statusCode, 200, read.body)
        assert.deepEqual(read.json(), withCount ? { rows: [{ count: 2 }] } : page(2, 5))
    }
})

test("time targets reserve the configured date window in addition to incoming chart filters", async t => {
    const { post, totals, customer } = await setup(t)
    for (const range of [undefined, { type: "rolling", unit: "day", count: 7 }] as const) {
        const accepted = await post(root, {
            version: 3, title: "日期预算", queries: [customer, totals],
            components: [source, { ...trend, subview: view(), time: { range } }],
        })
        assert.equal(accepted.statusCode, 201, accepted.body)
        const { id, revision } = accepted.json<{ id: string; revision: number }>()
        const read = await post(root + "/" + id + "/query", {
            revision, componentId: trend.id, params: { link: buyer, chart: range ? dates : undefined },
        })
        assert.equal(read.statusCode, 200, read.body)
    }
})

test("saves, previews and reads enforce column rights on the chart dimension, physical bucket field and page controls", async t => {
    const { app, headers, post, customer, calendar, list } = await setup(t)
    const path = "/api/datasources/" + list.datasourceId
    const { preferences } = (await app.inject({ method: "GET", url: path + "/schema", headers })).json()
    const document = {
        version: 3, title: "图表权限", queries: [customer, calendar, list, { ...list, id: "byDate" }, { ...list, id: "public", inputs: ["amount"] }],
        components: [{ ...source, pageFilters: table.controls }, period, { ...table, controls: undefined, subview: view() },
            { ...table, id: "byDate", queryId: "byDate", controls: undefined, subview: view(period.id) },
            { ...table, id: "public", queryId: "public", controls: undefined }],
    }
    const saved = await post(root, document)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    const url = root + "/" + id + "/query"
    let policyRevision = preferences.revision
    for (const [name, link] of [["buyer", buyer], ["placed", january], ["channel", { ...buyer, controls: { channel: "web" } }]] as const) {
        const update = await app.inject({
            method: "PUT", url: path + "/metadata", headers,
            payload: { ...preferences, revision: policyRevision++, access: { version: 3, tables: [{ name: list.table,
                columns: preferences.access.tables[0].columns.filter((c: { name: string }) => c.name !== name) }] } },
        })
        assert.equal(update.statusCode, 200, update.body)
        const request = { componentId: name === "placed" ? "byDate" : table.id, params: { link } }
        for (const denied of [
            await post(root, document), await post(root + "/preview", { document, ...request }),
            await post(url, { revision, ...request }), await post(url, { revision, ...request }, { "x-shuriva-page-info": "total" }),
        ]) {
            assert.ok([400, 403].includes(denied.statusCode), name + denied.body)
            assert.doesNotMatch(denied.body, /"rows"|"total"|99999/)
        }
        const plain = await post(url, { revision, componentId: "public" })
        assert.equal(plain.statusCode, 200, plain.body)
    }
})

test("row details inherit only the selected table's chart, fixed predicates, and primary key", async t => {
    const { document, post, list } = await setup(t)
    const detail = { id: "detail", queryId: list.id, title: "详情", type: "detail", rowFrom: { componentId: table.id, keyField: "id" } }
    const personal = { ...list, id: detail.queryId, sql: list.sql!.replace("ORDER BY", "AND amount < 70 ORDER BY") }
    const draft = { ...document, components: [...document.components, detail], queries: document.queries.map(q => q.id === list.id ? personal : q) }
    const saved = await post(root, draft)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    const url = root + "/" + id + "/query"
    const read = (rowKey: number, link?: object) => post(url, { componentId: detail.id, revision, params: { rowKey, link } })
    for (const [key, link, expected] of [
        [2, buyer, [row(2)]], [3, buyer, []], [3, { ...buyer, value: "B" }, [row(3)]],
        [7, buyer, []], [8, buyer, []], [9, buyer, []],
    ] as const) {
        const result = await read(key, link)
        assert.equal(result.statusCode, 200, result.body)
        assert.deepEqual(result.json().rows, expected)
        const preview = await post(root + "/preview", { document: draft, componentId: detail.id, params: { rowKey: key, link } })
        assert.equal(preview.statusCode, 200, preview.body)
        assert.deepEqual(preview.json().rows, expected)
    }
    assert.equal((await read(2)).statusCode, 400)
    assert.equal((await read(2, january)).statusCode, 400)
    assert.equal((await read(2, { ...buyer, componentId: trend.id })).statusCode, 400)
    const unrelated = { ...draft, components: [...document.components, { ...detail, rowFrom: { ...detail.rowFrom, componentId: "separate" } }] }
    assert.equal((await post(root + "/preview", { document: unrelated, componentId: detail.id, params: { rowKey: 2, link: buyer } })).statusCode, 400)
    const edited = workspaceDocumentSchema.parse(draft)
    const current = workspaceDocumentSchema.parse(document)
    const changed = workspaceDocumentSchema.parse({ ...draft, queries: draft.queries.map(q =>
        q.id === source.queryId ? { ...q, parameters: { state: "cancelled" } } : q) })
    assert.notEqual(componentReadKey(edited, detail.id), componentReadKey(changed, detail.id))
    assert.ok(changedBindingQueries(changed, edited).has(detail.queryId))
    assert.ok(changedBindingQueries(edited, current).has(source.queryId))
})

test("private calendar clips a bucket to the source window, applies target dates and grain independently before grouping", async (t) => {
    const { read } = await setup(t, period.id)
    assert.deepEqual(await read(january), page(2, 3, 4, 5))
    const monday = { ...january, value: "2025-12-29", chart: { ...dates, unit: "week" } }
    assert.deepEqual(await read(monday), page(2, 3, 4, 5))
    assert.deepEqual(await read({ componentId: period.id, value: dates.range.from }), page(2, 3, 4))
    const hour = (h: string) => read({ ...january, value: dates.range.from + " " + h + ":00:00", chart: { ...dates, unit: "hour" } })
    assert.deepEqual(await hour("22"), page(4))
    assert.deepEqual(await hour("23"), page(3))
    assert.deepEqual(await read(january, { chart: { ...dates, unit: "week" } }, trend.id), {
        rows: [{ day: "2025-12-29", total: 140 }], hasMore: false,
    })
    const customer = await setup(t)
    assert.deepEqual(await customer.read(buyer, { chart: { unit: "day", range: { type: "fixed", from: dates.range.from, to: dates.range.from } } }, trend.id), {
        rows: [{ day: dates.range.from, total: 60 }], hasMore: false,
    })
})

test("reject unbound, stale, unauthenticated, malformed and historical selections and withhold private script grants", async (t) => {
    const before = process.env.SHURIVA_BROWSER_TRANSFORMS
    process.env.SHURIVA_BROWSER_TRANSFORMS = "1"
    t.after(() => {
        if (before === undefined) delete process.env.SHURIVA_BROWSER_TRANSFORMS
        else process.env.SHURIVA_BROWSER_TRANSFORMS = before
    })
    const { app, post, url, request, pathRoot, read } = await setup(t)
    const calendar = await setup(t, period.id)
    const valid = { ...request, params: { link: buyer } }
    assert.equal((await app.inject({ method: "POST", url, payload: valid, headers: WRITE_HEADERS })).statusCode, 401)
    assert.equal((await post(url, { ...valid, revision: 999 })).statusCode, 409)
    assert.equal((await post(url, { ...valid, componentId: "separate" })).statusCode, 400)
    assert.equal((await post(pathRoot + "/versions/query", { ...valid, targetRevision: 0 }, {
        [VERSION_READ_HEADER]: randomUUID(),
    })).statusCode, 400)
    const version = await post(pathRoot + "/versions/preview", { revision: request.revision, targetRevision: 0 })
    assert.equal(version.statusCode, 200, version.body)
    assert.doesNotMatch(version.body, /"links"/)
    const headers = { [TRANSFORM_READ_HEADER]: "1", [TRANSFORM_HEADER]: TRANSFORM_PROTOCOL }
    assert.ok((await post(url, { ...request, componentId: "separate" }, headers)).json().transformRead)
    assert.ok(!("transformRead" in await read(buyer, {}, table.id, headers)))
    assert.ok(!("transformRead" in await read(buyer, {}, trend.id, headers)))
    assert.ok((await post(url, { ...request, componentId: source.id }, headers)).json().transformRead)
    for (const link of [
        { ...buyer, componentId: "forged" }, { ...buyer, componentId: trend.id }, { ...buyer, field: "channel" },
        { ...buyer, value: null }, { ...buyer, value: true }, { ...buyer, value: 123 }, { ...buyer, value: "a".repeat(4001) },
        { ...buyer, value: "[二进制 · 2 字节]" }, { ...buyer, value: 2 ** 60 }, { ...buyer, chart: dates },
        { ...january, value: "2026-01-03" }, { ...january, value: "2026-02-01" }, { ...january, value: "2026-02-29" },
        { ...january, chart: { unit: "week" } }, { ...january, chart: { unit: "hour" } },
        { ...january, chart: { unit: "hour" }, value: "2026-01-01 24:00:00" },
    ]) {
        const result = link.componentId === period.id ? await calendar.post(calendar.url, { ...calendar.request, params: { link } })
            : await post(url, { ...request, params: { link } })
        assert.equal(result.statusCode, 400, JSON.stringify(link) + result.body)
        assert.doesNotMatch(result.body, /"rows"|99999/)
    }
    assert.ok(!exportRequestSchema.safeParse({ revision: 1, params: valid.params, idempotencyKey: randomUUID() }).success)
})

test("preview and save revalidate both endpoints against the editing scope and all combined filter budgets", async (t) => {
    const { app, post, headers, document, id, revision, pathRoot, list } = await setup(t)
    const params = {
        link: buyer, controls: { channel: "web" },
        table: { search: { fields: ["id"], value: "2" }, where: {
            join: "and", groups: [{ join: "and", rules: [{ field: "id", operator: "gte", values: [2] }] }],
        } },
    }
    const preview = (conditions: number) => post(root + "/preview", {
        document: { ...document, queries: document.queries.map(q => q.id === list.id ? { ...q, filters: Array(conditions).fill(minimum) } : q) },
        componentId: table.id, params,
    })
    assert.deepEqual((await preview(0)).json(), page(2))
    assert.equal((await preview(16)).statusCode, 400)
    const scope = await app.inject({
        method: "PUT", headers, url: "/api/datasources/" + list.datasourceId + "/metadata",
        payload: { revision: 1, tables: [], relations: [], access: { version: 3, tables: [
            { name: list.table, columns: ["id", "amount", "channel", "placed"].map(readableField) },
        ] } },
    })
    assert.equal(scope.statusCode, 200, scope.body)
    const scopedPreview = (draft: object) => post(root + "/preview", {
        document: draft, componentId: table.id, params, baseline: { id, revision },
    })
    const baselineDenied = await scopedPreview(document)
    assert.equal(baselineDenied.statusCode, 403, baselineDenied.body)
    assert.doesNotMatch(baselineDenied.body, /"rows"|99999/)
    for (const changed of [list.id, source.queryId]) {
        const draft = { ...document, queries: document.queries.map(q => q.id === changed ? { ...q, limit: 10 } : q) }
        const denied = await scopedPreview(draft)
        assert.equal(denied.statusCode, 400, denied.body)
        assert.doesNotMatch(denied.body, /"rows"|99999/)
        const update = await app.inject({ method: "PUT", url: pathRoot, headers, payload: { document: draft, revision } })
        assert.equal(update.statusCode, 400, update.body)
        assert.doesNotMatch(update.body, /"rows"|99999/)
    }
})

test("private tables can own row details without allowing direct, cross-source or chained chart targets", () => {
    const { customer, totals, list } = queries(randomUUID())
    const draft = { version: 3, title: "订单", queries: [customer, totals, list], components: [source, trend, { ...table, subview: view() }] }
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
    assert.ok(valid({ components: [...draft.components, detail] }))
    assert.equal(valid({ components: [...draft.components, child], queries: [...draft.queries, childQuery] }), false)
    for (const change of [
        { queries: [customer, totals, { ...list, datasourceId: randomUUID() }] },
        { queries: [customer, totals, { ...list, table: "other" }] },
        { queries: [{ ...customer, having: [{ ...minimum, field: "total" }] }, totals, list] },
        { components: [source, { ...trend, links: ["list"] }, table] },
        { components: [{ ...source, links: [detail.id] }, trend, table, detail] },
        { components: [source, trend, { ...table, controls: undefined }, controls] },
        { components: [{ ...source, links: [controls.id] }, trend, table, controls] },
        { components: [{ ...source, links: [child.id] }, trend, table, child], queries: [...draft.queries, childQuery] },
        { actions: [action] },
    ]) assert.equal(valid(change), false)
})

test("every SQL dialect binds clipped half-open bucket boundaries and the source dimension separately from target filters", () => {
    const id = randomUUID()
    const { list, calendar, customer, totals } = queries(id)
    const tables: TableInfo[] = [{ name: "orders", kind: "table", columns: [
        { name: "id", type: "integer", primaryKeyPosition: 1, nullable: false }, { name: "amount", type: "integer" }, { name: "buyer", type: "text" }, { name: "channel", type: "text" },
        { name: "placed", type: "timestamp" }, { name: "state", type: "text" },
    ] }, { name: "items", kind: "table", columns: [
        { name: "id", type: "integer", primaryKeyPosition: 1 }, { name: "amount", type: "integer" }, { name: "order_id", type: "integer" },
    ] }]
    const relation = {
        id: randomUUID(), source: "user", fromTable: "items", toTable: "orders", mappings: [{ from: "order_id", to: "id" }],
    } satisfies QueryRelation
    const child = { ...list, id: "items", table: "items", inputs: ["amount"], fields: ["id", "amount", "order_id"],
        sql: "SELECT id, amount, order_id FROM items WHERE amount >= :minimum" }
    const config = { host: "localhost", database: "db", user: "reader", password: "", ssl: false }
    const sources: Datasource[] = [
        { id, name: "SQLite", engine: "sqlite", config: { path: "fixture" } },
        { id, name: "PostgreSQL", engine: "postgresql", config: { ...config, schema: "public", port: 5432 } },
        { id, name: "MySQL", engine: "mysql", config: { ...config, port: 3306 } },
    ]
    for (const source of sources) {
        const projected = { ...list, fields: ["id", "placed"], sql: "SELECT id, placed FROM orders WHERE amount >= :minimum" }
        const privateRows = compileQuery(source, projected, tables, "rows", [], { link: { query: calendar, params: { ...january, chart: { ...dates, unit: "month" } } } })
        const withoutAnnotations = compileQuery(source, projected, tables, "rows", [], {
            link: { query: { ...calendar, annotations: undefined }, params: january },
        })
        assert.equal(withoutAnnotations.sql, privateRows.sql)
        assert.deepEqual(withoutAnnotations.parameters, privateRows.parameters)
        const wallClock = /CAST\(`placed` AS CHAR\) AS `placed`/
        assert.equal(privateRows.calendarZone, source.engine === "mysql" ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined)
        assert.doesNotMatch(compileQuery(source, projected, tables, "rows", []).sql, wallClock)
        const days = ["2026-01-01", "2026-01-05"]
        const bounds = days.flatMap(date => {
            const instant = new Date(date + "T00:00:00")
            return source.engine === "mysql" ? [instant.getTime() / 1000] as (number | string)[]
                : source.engine === "sqlite" ? [instant.toISOString(), date] : [date]
        })
        assert.deepEqual(privateRows.parameters, [...bounds, "paid", ...days, 10])
        const time = compileQuery(source, totals, tables, "rows", [], {
            chart: dates, link: { query: calendar, params: { ...january, chart: { ...dates, unit: "quarter" } } },
        })
        assert.deepEqual(time.parameters, [...bounds, ...bounds, "paid", ...days, 10])
        assert.doesNotMatch(time.sql, /2026|paid/)
        assert.match(time.sql, / >= .* AND .* < .* GROUP BY/)
        const value = "A' OR 1=1 --"
        const selection = compileQuery(source, list, tables, "tableTotal", [], { link: { query: customer, params: { ...buyer, value } } })
        assert.deepEqual(selection.parameters, ["paid", value, 10])
        const detailOptions = { rowIdentity: { field: "id", value: 2 }, link: { query: customer, params: { ...buyer, value } } }
        const detail = compileQuery(source, list, tables, "rows", [], detailOptions)
        assert.deepEqual(detail.parameters, ["paid", value, 10, 2])
        assert.doesNotMatch(detail.sql, /1=1/)
        assert.doesNotThrow(() => compileQuery(source, { ...list, filters: Array(18).fill(minimum) }, tables, "rows", [], detailOptions))
        assert.throws(() => compileQuery(source, { ...list, filters: Array(19).fill(minimum) }, tables, "rows", [], detailOptions))
        assert.doesNotMatch(selection.sql, /1=1/)
        const count = compileQuery(source, list, tables, "count", [], { link: { query: customer, params: buyer } })
        assert.deepEqual(count.parameters, ["paid", buyer.value, 10])
        const mapping = resolveRowsRelation(id, source.engine, tables, [relation], relation.id)
        assert.ok(mapping)
        const parent = { relationId: relation.id, mappingFingerprint: mapping.mappingFingerprint, query: list, key: 2 }
        const related = compileQuery(source, child, tables, "rows", [relation], { parent })
        assert.deepEqual(related.parameters, [10, 2, 10])
        assert.doesNotMatch(related.sql, /1=1/)
        assert.match(related.sql.replaceAll("\x60", '"'), /EXISTS .*linked_parent\."id" = "items"\."order_id" AND linked_parent\."id" = /)
        assert.throws(() => compileQuery(source, child, tables, "rows", [relation], { parent, link: detailOptions.link }))
        assert.throws(() => compileQuery(source, list, tables, "rows", [], {
            link: { query: { ...customer, datasourceId: randomUUID() }, params: buyer },
        }))
    }
})
