import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { changedBindingQueries } from "../../server/workspaces/bindings.js"
import { workspaceV2DocumentSchema } from "../../shared/schemas/workspace.js"
import { VERSION_DISPLAY_HEADER, VERSION_READ_HEADER, versionDisplayPreviewSchema } from "../../shared/schemas/workspace-versions.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const root = "/api/workspaces"
const chart = {
    id: "trend", queryId: "q", type: "chart", chartType: "bar", title: "订单趋势", xField: "period", yField: "total",
}
const series = [
    { field: "buyers", label: "人数", axis: "right", mark: "line", format: { format: "number" } },
    { field: "average", label: "均价", mark: "area" },
]
const custom = { range: "custom", unit: "month", from: "2026-01-08", to: "2026-01-21", fill: "zero" }
const documentFor = (query: object, changes: object) => ({
    version: 2, title: "订单", queries: [query], components: [{ ...chart, ...changes }],
})

function daily(datasourceId: string) {
    return {
        id: chart.queryId, datasourceId, table: "orders", fields: ["period", "total", "buyers", "average"],
        timeBucket: { field: "placed", as: "period", unit: "day" }, groupBy: ["period"],
        aggregates: [
            { field: "amount", fn: "sum", as: "total" }, { field: "buyer", fn: "countDistinct", as: "buyers" },
            { field: "amount", fn: "avg", as: "average" },
        ],
    }
}

async function setup(t: TestContext) {
    const { app, directory, login, createSource } = await createFixture(t)
    const path = join(directory, "orders.sqlite")
    const db = new Database(path)
    try {
        db.exec(`
            CREATE TABLE orders (placed DATETIME, region TEXT, buyer INTEGER, amount REAL, secret INTEGER, attachment BLOB);
            INSERT INTO orders VALUES
                ('2026-01-01', 'East', 1, 5, 550001, X'01'), ('2026-01-10', 'West', 2, 10, 550002, X'02'),
                ('2026-01-10', 'East', 1, 15, 550003, X'03'), ('2026-01-20', 'East', 1, 20, 550004, X'04'),
                ('2026-01-31', 'West', 3, 30, 550005, X'05');
        `)
    } finally {
        db.close()
    }
    const cookie = await login()
    const id = await createSource(cookie, "Orders", path)
    const headers = { ...WRITE_HEADERS, cookie, "x-shuriva-page-info": "1" }
    const post = (url: string, payload: object, extra = {}) =>
        app.inject({ method: "POST", url, headers: { ...headers, ...extra }, payload })
    const preview = (document: object, params = {}) => post(root + "/preview", { componentId: chart.id, document, params })
    return { app, query: daily(id), headers, path, post, preview }
}

test("series resolve numeric outputs, while split charts retain one row per calendar bucket and category", async (t) => {
    const { query, preview, post } = await setup(t)
    const document = documentFor(query, { series })
    const params = { chart: { unit: "month" } }
    const page = { rows: [{ period: "2026-01-01", total: 80, buyers: 3, average: 16 }], hasMore: false }
    assert.deepEqual((await preview(document, params)).json(), page)
    const saved = await post(root, document)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json()
    assert.deepEqual((await post(root + "/" + id + "/query", { revision, componentId: chart.id, params })).json(), page)
    const split = (field: string) => documentFor({
        ...query, fields: ["period", field, "total"], groupBy: ["period", field], aggregates: [query.aggregates[0]],
    }, { splitBy: field })
    assert.deepEqual((await preview(split("region"), params)).json(), {
        rows: [{ period: "2026-01-01", region: "East", total: 40 }, { period: "2026-01-01", region: "West", total: 40 }],
        hasMore: false,
    })
    const text = { ...query, fields: [...query.fields, "last"], aggregates: [...query.aggregates, { field: "region", fn: "max", as: "last" }] }
    for (const invalid of [
        documentFor(text, { series: [...series, { field: "last", format: { format: "number" } }] }),
        documentFor(text, { yField: "last", series }), split("attachment"),
    ]) {
        assert.ok(workspaceV2DocumentSchema.safeParse(invalid).success)
        for (const response of [await preview(invalid), await post(root, invalid)]) {
            assert.equal(response.statusCode, 400, response.body)
            assert.equal(response.json().code, "workspace_invalid_chart_binding")
            assert.doesNotMatch(response.body, /"rows"|East|West/)
        }
    }
})

test("historical layout redacts series names and date literals, and the server executes the original custom interval", async (t) => {
    const { query, post } = await setup(t)
    const document = documentFor(query, { series })
    const initialDocument = documentFor(query, { time: custom, series: [series[0], { ...series[1], label: "secret-key" }] })
    const saved = await post(root, { document, initialDocument })
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json()
    const url = root + "/" + id + "/versions/"
    const target = { revision, targetRevision: 0 }
    const protocol = { [VERSION_DISPLAY_HEADER]: "1", [VERSION_READ_HEADER]: randomUUID() }
    const layout = await post(url + "preview", target, protocol)
    assert.equal(layout.statusCode, 200, layout.body)
    assert.doesNotMatch(layout.body, /secret-key|2026-01-08|2026-01-21/)
    const component = versionDisplayPreviewSchema.parse(layout.json()).document.components[0]
    assert.ok(component?.type === "chart")
    assert.deepEqual(component.time, { range: "all", unit: "month", fill: "zero" })
    assert.deepEqual(component.series?.map((item) => item.label), ["人数", "已隐藏名称"])
    for (const params of [{}, { chart: { unit: "month" } }, { chart: { unit: "day", from: "2026-01-01", to: "2026-01-31" } }]) {
        const result = await post(url + "query", { ...target, componentId: chart.id, params }, protocol)
        assert.deepEqual(result.json().rows, [{ period: "2026-01-01", total: 45, buyers: 2, average: 15 }])
        assert.equal(result.json().hasMore, false)
    }
})

test("additional measures never bypass source scope or reuse an old numeric type after the schema changes", async (t) => {
    const { app, query, headers, path, post, preview } = await setup(t)
    const raw = { id: query.id, datasourceId: query.datasourceId, table: query.table, fields: ["region", "amount", "buyer"] }
    const axes = { xField: "region", yField: "amount" }
    const scope = await app.inject({
        method: "PUT", url: "/api/datasources/" + query.datasourceId + "/metadata", headers,
        payload: { revision: 0, tables: [], relations: [], aiScope: { mode: "selected", tables: [
            { name: query.table, columns: raw.fields },
        ] } },
    })
    assert.equal(scope.statusCode, 200, scope.body)
    const invalid = documentFor({ ...raw, fields: [...raw.fields, "secret"] }, { ...axes, series: [{ field: "secret" }] })
    for (const result of [await preview(invalid), await post(root, invalid)]) {
        assert.equal(result.statusCode, 400, result.body)
        assert.doesNotMatch(result.body, /"rows"|55000/)
    }
    const saved = await post(root, documentFor(raw, { ...axes, series: [{ field: "buyer" }] }))
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json()
    const read = () => post(root + "/" + id + "/query", { revision, componentId: chart.id })
    assert.equal((await read()).statusCode, 200)
    const db = new Database(path)
    try {
        db.exec("ALTER TABLE orders RENAME COLUMN buyer TO old_buyer; ALTER TABLE orders ADD COLUMN buyer TEXT")
    } finally {
        db.close()
    }
    const denied = await read()
    assert.equal(denied.statusCode, 400, denied.body)
    assert.equal(denied.json().code, "workspace_invalid_chart_binding")
})

test("presentation-only series edits retain bindings and any change of measure or split field rechecks the query", () => {
    const query = daily(randomUUID())
    const doc = (changes: object) => workspaceV2DocumentSchema.parse(documentFor(query, changes))
    const original = doc({ series: [series[0]] })
    const styled = doc({ series: [{ field: "buyers", label: "购买人数", format: { format: "number", precision: 0 }, mark: "bar" }] })
    assert.deepEqual(changedBindingQueries(styled, original), new Set())
    assert.deepEqual(changedBindingQueries(doc({ series: [series[1]] }), original), new Set([query.id]))
    const grouped = { ...query, fields: [...query.fields, "region"], groupBy: ["period", "region"] }
    const before = workspaceV2DocumentSchema.parse(documentFor(grouped, {}))
    const split = workspaceV2DocumentSchema.parse(documentFor(grouped, { splitBy: "region" }))
    assert.deepEqual(changedBindingQueries(split, before), new Set([query.id]))
})
