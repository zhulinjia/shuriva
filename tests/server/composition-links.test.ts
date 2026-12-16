import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { WORKSPACE_QUERY_FILTER_LIMIT } from "../../shared/schemas/workspace.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const root = "/api/workspaces"
const region = { id: "region", label: "地区", field: "name", valueType: "text", operator: "eq" }
const key = { id: "key", label: "编号", field: "id", valueType: "integer", operator: "eq" }
const chart = {
    type: "chart", chartType: "bar", id: "states", title: "按状态", queryId: "groups", xField: "status", yField: "qty",
    links: ["list", "direct", "sum"], pageFilters: [region],
}
const table = { type: "table", id: "list", title: "明细", queryId: "records", controls: [key] }
const direct = { type: "count", id: "direct", title: "直接计数", queryId: table.queryId }
const shared = { ...direct, id: "shared", title: "跟随计数", filtersFrom: { tableId: table.id, controlIds: [key.id] } }
const metric = { type: "metric", id: "sum", title: "编号合计", queryId: "totals", field: "total" }
const detail = {
    type: "detail", id: "selected", title: "选中记录", queryId: "detail",
    rowFrom: { componentId: table.id, keyField: "id" },
}
const link = { componentId: chart.id, value: "enabled", controls: { region: "east" } }

async function setup(t: TestContext) {
    const { app, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const datasourceId = await createSource(cookie, "地区", createSqliteFile("enabled", ["east", "east", "west", "east", "west", "east"]))
    const headers = { ...WRITE_HEADERS, cookie }
    const base = { table: "records", datasourceId }
    const groups = {
        ...base, id: chart.queryId, fields: ["status", "qty"], groupBy: ["status"],
        aggregates: [{ fn: "count", field: "id", as: "qty" }], filters: [{ field: "id", operator: "gte", value: 2 }],
    }
    const records = {
        ...base, id: table.queryId, fields: ["id"], filters: [{ field: "id", operator: "lte", value: 5 }],
        orderBy: { field: "id", direction: "asc" }, limit: 1,
    }
    const totals = {
        ...base, id: metric.queryId, fields: [metric.field], filters: records.filters,
        aggregates: [{ fn: "sum", field: "id", as: metric.field }],
    }
    const personal = { ...base, id: detail.queryId, fields: ["id", "name"] }
    const document = {
        version: 2, title: "图表分组与页面筛选", queries: [groups, records, totals, personal],
        components: [chart, table, direct, shared, metric, detail, { ...direct, id: "independent" }],
    }
    const save = (payload: object) => app.inject({ method: "POST", url: root, headers, payload })
    const saved = await save(document)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    const read = (componentId: string, params: object, preview = false, total = false) => app.inject({
        method: "POST", url: preview ? root + "/preview" : root + "/" + id + "/query",
        headers: { ...headers, "x-shuriva-page-info": total ? "total" : "1" },
        payload: { ...(preview ? { document } : { revision }), componentId, params },
    })
    return { app, headers, datasourceId, save, document, groups, records, read }
}

test("source filters follow linked rows, totals, independent and inherited KPI reads, and selected details in preview and after save", async t => {
    const { read } = await setup(t)
    for (const preview of [true, false]) {
        const rows = async (id: string, extra = {}) => {
            const response = await read(id, { link, ...extra }, preview)
            assert.equal(response.statusCode, 200, response.body)
            return response.json().rows
        }
        assert.deepEqual(await rows(table.id), [{ id: 2 }])
        assert.deepEqual(await rows(table.id, { offset: 1 }), [{ id: 4 }])
        assert.deepEqual((await read(table.id, { link }, preview, true)).json(), { total: 2 })
        assert.deepEqual(await rows(metric.id), [{ total: 6 }])
        assert.deepEqual(await rows(direct.id), [{ count: 2 }])
        assert.deepEqual(await rows(shared.id), [{ count: 2 }])
        assert.deepEqual(await rows(shared.id, { controls: { key: 2 } }), [{ count: 1 }])
        assert.deepEqual(await rows(shared.id, { controls: { key: 3 } }), [{ count: 0 }])
        assert.deepEqual(await rows(detail.id, { rowKey: 4 }), [{ id: 4, name: "east" }])
        // Respect source fixed conditions (1), its page control (3), and the table's own limit (6).
        for (const rowKey of [1, 3, 6]) assert.deepEqual(await rows(detail.id, { rowKey }), [])
        assert.deepEqual((await read("independent", {}, preview)).json().rows, [{ count: 5 }])
        assert.equal((await read("independent", { link }, preview)).statusCode, 400)
        assert.equal((await read(shared.id, { link: { ...link, controls: { key: 2 } } }, preview)).statusCode, 400)
        assert.equal((await read(shared.id, { link, controls: link.controls }, preview)).statusCode, 400)
    }
})

test("revoking filter permission on the chart source blocks all linked reads without affecting an independent count", async t => {
    const { read, app, headers, datasourceId } = await setup(t)
    const url = "/api/datasources/" + datasourceId
    const { preferences } = (await app.inject({ url: url + "/schema", headers })).json()
    const denied = await app.inject({
        method: "PUT", url: url + "/metadata", headers,
        payload: { ...preferences, access: { tables: [{ name: "records", columns: [{ name: region.field, filter: false }] }] } },
    })
    assert.equal(denied.statusCode, 200, denied.body)
    for (const preview of [true, false]) {
        for (const id of [table.id, metric.id, direct.id, shared.id, detail.id]) {
            const result = await read(id, id === detail.id ? { link, rowKey: 2 } : { link }, preview)
            assert.equal(result.statusCode, 403, result.body)
            assert.doesNotMatch(result.body, /east|west/)
        }
        assert.equal((await read(table.id, { link }, preview, true)).statusCode, 403)
        assert.deepEqual((await read("independent", {}, preview)).json().rows, [{ count: 5 }])
    }
})

test("source controls and dependent row keys count toward the saved condition limit, and inherited links cannot be targeted twice", async t => {
    const { save, document, groups, records } = await setup(t)
    for (const id of [shared.id, detail.id]) {
        const source = { ...chart, links: [table.id, id] }
        const invalid = await save({ ...document, components: [source, ...document.components.slice(1)] })
        assert.equal(invalid.statusCode, 400)
    }
    const saveRows = (n: number) => save({
        ...document, components: [{ ...chart, links: [table.id] }, { ...table, controls: undefined }, { ...detail, queryId: table.queryId }],
        queries: [groups, { ...records, filters: Array(n).fill(records.filters[0]) }],
    })
    // One source predicate, a group value, a source control and one selected primary key.
    const fit = WORKSPACE_QUERY_FILTER_LIMIT - 4
    const accepted = await saveRows(fit)
    assert.equal(accepted.statusCode, 201, accepted.body)
    assert.equal((await saveRows(fit + 1)).statusCode, 400)
})
