import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../shared/schemas/browser-transform.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import type { TableAccess } from "../../shared/schemas/source-access.js"
import { TRANSFORM_READ_HEADER } from "../../shared/schemas/transform-access.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const root = "/api/workspaces"
const date = "2026-01-01"
const chart = {
    type: "chart", id: "daily", title: "每日注册人数", queryId: "days", chartType: "line", xField: "day", yField: "users",
    pageFilters: [{ id: "region", field: "region", label: "区域", valueType: "text", operator: "eq" }],
}
const list = { type: "table", id: "original", title: "原用户列表", queryId: "users" }
const subview = { ownerId: chart.id, event: "point", mode: "drawer", title: "日期明细" }
const child = { type: "table", id: "registrations", queryId: "dayRows", title: "当天注册", subview }
const link = { componentId: chart.id, value: date, chart: { unit: "day" }, controls: { region: "east" } }

async function setup(t: TestContext, scripts = false) {
    if (scripts) {
        const previous = process.env.SHURIVA_BROWSER_TRANSFORMS
        process.env.SHURIVA_BROWSER_TRANSFORMS = "1"
        t.after(() => {
            if (previous === undefined) delete process.env.SHURIVA_BROWSER_TRANSFORMS
            else process.env.SHURIVA_BROWSER_TRANSFORMS = previous
        })
    }
    const { app, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const path = createSqliteFile("active", [])
    const db = new Database(path)
    try {
        db.exec(`
            ALTER TABLE records ADD COLUMN registered DATETIME;
            ALTER TABLE records ADD COLUMN region TEXT;
            INSERT INTO records VALUES
                (1,'before','active','2025-12-31 23:59:59','east'),
                (2,'start','active','2026-01-01 00:00:00','east'),
                (3,'hidden-state','disabled','2026-01-01 12:00:00','east'),
                (4,'hidden-region','active','2026-01-01 12:00:00','west'),
                (5,'end','active','2026-01-01 23:59:59.999','east'),
                (6,'after','active','2026-01-02 00:00:00','east');
        `)
    } finally { db.close() }
    const datasourceId = await createSource(cookie, "注册", path)
    const headers = {
        ...WRITE_HEADERS, cookie, ...(scripts ? { [TRANSFORM_HEADER]: TRANSFORM_PROTOCOL, [TRANSFORM_READ_HEADER]: "1" } : {}),
    }
    const post = (url: string, payload: object, extra = {}) => app.inject({
        url, method: "POST", headers: { ...headers, ...extra }, payload,
    })
    const base = { datasourceId, table: "records", operation: { id: "data.query", version: 2 } }
    const days = { ...base, id: chart.queryId, fields: ["day", "users"], inputs: ["region"],
        sql: "SELECT DATE(registered) AS day, COUNT(id) AS users FROM records WHERE status = :state GROUP BY DATE(registered)", parameters: { state: "active" },
        timeAxis: { as: "day", field: "registered", unit: "day" }, annotations: { dimensions: ["day"], measures: [{ fn: "count", field: "id", as: "users" }] } }
    const users = { ...base, id: list.queryId, fields: ["id"], sql: "SELECT id FROM records ORDER BY id" }
    const dayRows = { ...users, identity: "id", id: child.queryId, fields: ["id", "name"], sql: "SELECT id, name FROM records ORDER BY id", limit: 1 }
    const document = { version: 3, title: "独立点击明细", queries: [days, users, dayRows], components: [chart, list, child] }
    const saved = await post(root, document)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    const read = (componentId: string, params: object, draft: boolean, total = false) => post(
        draft ? root + "/preview" : root + "/" + id + "/query",
        { ...(draft ? { document } : { revision }), componentId, params },
        { "x-shuriva-page-info": total ? "total" : "1" },
    )
    const details = (params: object, draft: boolean, mode: "page" | "total") => post(root + "/query-details", {
        ...(draft ? { kind: "draft", document } : { kind: "saved", id, revision }), componentId: child.id, params, mode,
    })
    async function restrict(rule: Omit<TableAccess, "name">) {
        const url = "/api/datasources/" + datasourceId
        const { preferences } = (await app.inject({ url: url + "/schema", headers })).json<DatasourceSchema>()
        const response = await app.inject({
            method: "PUT", headers, url: url + "/metadata",
            payload: { ...preferences, access: { version: 3, tables: [{ name: "records", ...rule }] } },
        })
        assert.equal(response.statusCode, 200, response.body)
    }
    return { read, details, days, users, dayRows, document, post, restrict, twin: () => createSource(cookie, "另一个来源", path) }
}

test("chart-owned rows and totals intersect the clicked day, owner conditions and local filters without changing the user list", async t => {
    const { read, details } = await setup(t)
    const original = { rows: [1, 2, 3, 4, 5, 6].map(id => ({ id })), hasMore: false, defaultSorts: [{ field: "id", direction: "asc" }] }
    const search = { fields: ["name"], value: "end" }
    for (const draft of [false, true]) {
        assert.deepEqual((await read(list.id, {}, draft)).json(), original)
        const point = (extra = {}, total = false) => read(child.id, { link, ...extra }, draft, total)
        assert.deepEqual((await point()).json(), { rows: [{ id: 2, name: "start" }], hasMore: true, defaultSorts: [{ field: "id", direction: "asc" }] })
        assert.deepEqual((await point({ offset: 1 })).json(), { rows: [{ id: 5, name: "end" }], hasMore: false, defaultSorts: [{ field: "id", direction: "asc" }] })
        assert.deepEqual((await point({}, true)).json(), { total: 2 })
        assert.deepEqual((await point({ table: { search } }, true)).json(), { total: 1 })
        assert.deepEqual((await point({ link: { ...link, value: "2026-01-02" } })).json().rows, [{ id: 6, name: "after" }])
        assert.deepEqual((await point({ link: { ...link, value: "2026-01-03" } })).json().rows, [])
        assert.deepEqual((await read(list.id, {}, draft)).json(), original)
        for (const mode of ["page", "total"] as const) {
            const response = await details({ link }, draft, mode)
            assert.equal(response.statusCode, 200, response.body)
            assert.match(response.json().sql, /registered/i)
            assert.doesNotMatch(response.body, /2026-01-01|east|active|hidden-region/)
        }
    }
})

test("no subview request may omit the point, use another owner or pass its selection to a sibling", async t => {
    const { read, details } = await setup(t)
    for (const draft of [false, true]) {
        for (const params of [
            {}, { link: { ...link, componentId: list.id } }, { link: { ...link, controls: { unknown: 1 } } },
            { link: { ...link, value: "2026-02-31" } }, { link: { ...link, chart: { range: { type: "fixed", from: "2026-01-02", to: "2026-01-03" } } } },
        ]) {
            for (const response of [
                await read(child.id, params, draft), await read(child.id, params, draft, true),
                await details(params, draft, "page"), await details(params, draft, "total"),
            ]) {
                assert.equal(response.statusCode, 400, response.body)
                assert.doesNotMatch(response.body, /"rows"|"total"|\bSELECT\b|hidden-region/)
            }
        }
        assert.equal((await read(list.id, { link }, draft)).statusCode, 400)
    }
})

test("owned components require a unique independent query and an eligible local owner", async t => {
    const { post, days, users, dayRows, document, twin } = await setup(t)
    const invalid = (ownerId: string) => ({ ...child, subview: { ...subview, ownerId } })
    const wrongSource = await twin()
    const docs = [
        { queries: [days, users, { ...dayRows, datasourceId: wrongSource }] },
        { queries: [days, users], components: [chart, list, { ...child, queryId: users.id }] },
        { components: [chart, list, child, { ...child, id: "second" }] },
        ...["missing", list.id, child.id].map(owner => ({ components: [chart, list, invalid(owner)] })),
        { components: [chart, list, { ...child, subview: { ...subview, event: "inspect" } }] },
    ]
    for (const patch of docs) {
        const body = { ...document, ...patch }
        const saved = await post(root, body)
        assert.equal(saved.statusCode, 400, saved.body)
        const preview = await post(root + "/preview", { document: body, componentId: child.id, params: { link } })
        assert.equal(preview.statusCode, 400, preview.body)
    }
})

test("revoking a referenced field blocks saved and draft subviews", async t => {
    const { read, details, restrict } = await setup(t)
    for (const name of ["registered", "region"]) {
        await restrict({ columns: ["id", "name", "status", "registered", "region"].filter(n => n !== name).map(readableField) })
        for (const draft of [false, true]) {
            for (const response of [
                await read(child.id, { link }, draft), await read(child.id, { link }, draft, true), await details({ link }, draft, "page"),
            ]) {
                assert.ok([400, 403].includes(response.statusCode), response.body)
                assert.doesNotMatch(response.body, /"rows"|"total"|\bSELECT\b|hidden-region/)
            }
            assert.equal((await read(list.id, {}, draft)).statusCode, 200)
        }
    }
})

test("card inspections inherit owner predicates and page controls for pages and totals and forbid unscoped row reads", async t => {
    const { post, users, days, dayRows } = await setup(t, true)
    const min = [{ field: "id", operator: "gte", value: 2 }]
    const base = { ...users, id: "base", inputs: ["region"], sql: "SELECT id FROM records WHERE status = :state", parameters: days.parameters }
    const count = { type: "count", id: "counter", title: "人数", queryId: base.id, filters: min, pageFilters: chart.pageFilters }
    const metric = { type: "metric", id: "total", title: "统计", queryId: base.id, field: "qty", pageFilters: chart.pageFilters }
    const total = { ...base, fields: ["qty"], sql: "SELECT COUNT(id) AS qty FROM records WHERE status = :state AND id >= 2" }
    const params = { controls: link.controls }
    for (const owner of [count, metric]) {
        const table = { ...child, subview: { ownerId: owner.id, event: "inspect", mode: "dialog", title: "明细" } }
        const document = {
            version: 3, title: "卡片明细", queries: [owner === count ? base : total, dayRows], components: [owner, table],
        }
        const saved = await post(root, document)
        assert.equal(saved.statusCode, 201, saved.body)
        const { id, revision } = saved.json<{ id: string; revision: number }>()
        const url = root + "/" + id + "/query"
        const read = { componentId: child.id, revision, params }
        assert.deepEqual((await post(url, read, { "x-shuriva-page-info": "total" })).json(), { total: 3 })
        const result = await post(url, { ...read, params: { ...params, table: { pageSize: 10 } } })
        assert.equal(result.json().transformRead, undefined)
        assert.deepEqual(result.json().rows.map(({ id }: { id: number }) => id), [2, 5, 6])
        assert.equal((await post(url, { ...read, params: { link } })).statusCode, 400)
        const detail = {
            id: "record", queryId: table.queryId, type: "detail", title: "单条记录",
            rowFrom: { componentId: table.id, keyField: "id" },
        }
        const nested = await post(root, { ...document, components: [...document.components, detail] })
        assert.equal(nested.statusCode, 400, nested.body)
    }
})

test("a point drawer can only inspect a row from its own query and the selected date", async t => {
    const { post, document, read } = await setup(t, true)
    for (const draft of [false, true]) {
        assert.ok((await read(list.id, {}, draft)).json().transformRead)
        const drawer = await read(child.id, { link }, draft)
        assert.equal(drawer.statusCode, 200, drawer.body)
        assert.equal(drawer.json().transformRead, undefined)
    }
    const detail = {
        id: "record", queryId: child.queryId, type: "detail", title: "单条记录",
        rowFrom: { componentId: child.id, keyField: "id" },
    }
    const add = (queryId: string) => post(root, { ...document, components: [...document.components, { ...detail, queryId }] })
    assert.equal((await add(list.queryId)).statusCode, 400)
    const saved = await add(child.queryId)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    const row = (params: object) => post(root + "/" + id + "/query", { componentId: detail.id, revision, params })
    assert.equal((await row({ rowKey: 2 })).statusCode, 400)
    const result = (await row({ link, rowKey: 2 })).json()
    assert.deepEqual(result.rows, [{ id: 2, name: "start" }])
    assert.equal(result.transformRead, undefined)
    for (const rowKey of [3, 4, 6]) assert.deepEqual((await row({ link, rowKey })).json().rows, [])
})

test("version previews protect both the private table and its surface title", async t => {
    const { post, document } = await setup(t)
    const title = "private@example.test"
    const initialDocument = { ...document, components: [chart, list, { ...child, title, subview: { ...subview, title } }] }
    const saved = await post(root, { document, initialDocument })
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json()
    const preview = await post(root + "/" + id + "/versions/preview", { revision, targetRevision: 0 })
    assert.equal(preview.statusCode, 200, preview.body)
    assert.doesNotMatch(preview.body, /private@example/)
    assert.match(preview.body, /已隐藏名称/)
})
