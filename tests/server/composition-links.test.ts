import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { fixtureAccess } from "../fixtures/assistant-input.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const root = "/api/workspaces"
const region = { id: "region", label: "地区", field: "name", valueType: "text", operator: "eq" }
const key = { id: "key", label: "编号", field: "id", valueType: "integer", operator: "eq" }
const chart = {
    type: "chart", chartType: "bar", id: "states", title: "按状态", queryId: "groups", xField: "status", yField: "qty",
    pageFilters: [region],
}
const table = { type: "table", id: "list", title: "明细", queryId: "records", controls: [key], pageFilters: [region] }
const drawer = { type: "table", id: "drawer", title: "分组明细", queryId: "detail",
    subview: { ownerId: chart.id, event: "point", mode: "drawer", title: "分组明细" } }
const direct = { type: "count", id: "direct", title: "直接计数", queryId: "independent" }
const shared = { ...direct, queryId: table.queryId, id: "shared", title: "地区计数", pageFilters: [region] }
const metric = { type: "metric", id: "sum", title: "编号合计", queryId: "totals", field: "total", pageFilters: [region] }
const detail = {
    type: "detail", id: "selected", title: "选中记录", queryId: "detail",
    rowFrom: { componentId: drawer.id, keyField: "id" },
}
const link = { componentId: chart.id, value: "enabled", controls: { region: "east" } }

async function setup(t: TestContext) {
    const { app, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const datasourceId = await createSource(cookie, "地区", createSqliteFile("enabled", ["east", "east", "west", "east", "west", "east"]))
    const headers = { ...WRITE_HEADERS, cookie }
    const base = { table: "records", datasourceId,operation:queryOperation,inputs:["name"] }
    const groups = {
        ...base, id: chart.queryId, fields: ["status", "qty"], sql:"SELECT status, COUNT(id) AS qty FROM records WHERE id >= 2 GROUP BY status",
        annotations:{dimensions:["status"],measures:[{fn:"count",field:"id",as:"qty"}]},
    }
    const records = {
        ...base, id: table.queryId, fields:["id"],identity:"id",sql:"SELECT id FROM records WHERE id <= 5 ORDER BY id ASC",limit:1,
    }
    const totals = {
        ...base, id: metric.queryId, fields: [metric.field], sql:"SELECT SUM(id) AS total FROM records WHERE id <= 5",
        annotations:{measures:[{fn:"sum",field:"id",as:metric.field}]},
    }
    const personal = { ...records, id: detail.queryId, sql:"SELECT id, name FROM records WHERE id <= 5 ORDER BY id ASC",fields: ["id", "name"] }
    const document = {
        version: 3, title: "图表分组与页面筛选", queries: [groups, records, totals, personal, { ...records, id: direct.queryId, inputs: undefined }],
        components: [chart, table, direct, shared, metric, drawer, detail],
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
    return { app, headers, datasourceId, save, document, groups, personal, read }
}

test("point selection affects only the private table and its row detail, while page filters require explicit recipients", async t => {
    const { read } = await setup(t)
    for (const preview of [true, false]) {
        const rows = async (id: string, params: object) => {
            const response = await read(id, params, preview)
            assert.equal(response.statusCode, 200, response.body)
            return response.json().rows
        }
        const filters = { controls: link.controls }
        assert.deepEqual(await rows(drawer.id, { link }), [{ id: 2, name: "east" }])
        assert.deepEqual(await rows(drawer.id, { link, offset: 1 }), [{ id: 4, name: "east" }])
        assert.deepEqual((await read(drawer.id, { link }, preview, true)).json(), { total: 2 })
        assert.deepEqual(await rows(detail.id, { link, rowKey: 4 }), [{ id: 4, name: "east" }])
        // One ID fails the owner's fixed predicate, one the page filter, and one the table's fixed predicate.
        for (const rowKey of [1, 3, 6]) assert.deepEqual(await rows(detail.id, { link, rowKey }), [])
        for (const target of [table, direct, shared, metric]) {
            assert.equal((await read(target.id, { link }, preview)).statusCode, 400)
        }
        assert.equal((await read(drawer.id, { link: { ...link, controls: { key: 2 } } }, preview)).statusCode, 400)
        assert.equal((await read(drawer.id, { link, ...filters }, preview)).statusCode, 400)
        assert.deepEqual(await rows(table.id, filters), [{ id: 1 }])
        assert.deepEqual((await read(table.id, filters, preview, true)).json(), { total: 3 })
        assert.deepEqual(await rows(metric.id, filters), [{ total: 7 }])
        assert.deepEqual(await rows(shared.id, filters), [{ count: 3 }])
        assert.deepEqual(await rows(table.id, { controls: { ...link.controls, key: 4 } }), [{ id: 4 }])
        assert.equal((await read(shared.id, { controls: { key: 4 } }, preview)).statusCode, 400)
        assert.deepEqual(await rows(direct.id, {}), [{ count: 5 }])
        assert.equal((await read(direct.id, filters, preview)).statusCode, 400)
    }
})

test("revoking a field blocks the point drawer and explicit recipients but preserves the independent count", async t => {
    const { read, app, headers, datasourceId } = await setup(t)
    const url = "/api/datasources/" + datasourceId
    const { preferences } = (await app.inject({ url: url + "/schema", headers })).json()
    const denied = await app.inject({
        method: "PUT", url: url + "/metadata", headers,
        payload: { ...preferences, access:fixtureAccess({records:["id","status"]}) },
    })
    assert.equal(denied.statusCode, 200, denied.body)
    for (const preview of [true, false]) {
        for (const id of [table.id, metric.id, drawer.id, shared.id, detail.id]) {
            const params = id === detail.id ? { link, rowKey: 2 } : id === drawer.id ? { link } : { controls: link.controls }
            const result = await read(id, params, preview)
            assert.ok([400,403].includes(result.statusCode), result.body)
            assert.ok(["workspace_field_unavailable","forbidden"].includes(result.json().code))
            assert.doesNotMatch(result.body, /east|west/)
        }
        assert.ok([400,403].includes((await read(drawer.id, { link }, preview, true)).statusCode))
        assert.deepEqual((await read(direct.id, {}, preview)).json().rows, [{ count: 5 }])
    }
})

test("only the private table reserves the owner filters and selected row key, cross-block bindings are rejected", async t => {
    const { save, document, groups, personal } = await setup(t)
    for (const id of [shared.id, detail.id]) {
        const source = { ...chart, links: [table.id, id] }
        const invalid = await save({ ...document, components: [source, ...document.components.slice(1)] })
        assert.equal(invalid.statusCode, 400)
    }
    const saveRows = (n: number) => save({
        ...document, components: [chart, drawer, detail],
        queries: [groups, { ...personal, filters: Array(n).fill({field:"id",operator:"lte",value:5}) }],
    })
    // Persist SQL only. A client cannot inject an additional runtime predicate into the document.
    const accepted = await saveRows(0)
    assert.equal(accepted.statusCode, 201, accepted.body)
    assert.equal((await saveRows(1)).statusCode, 400)
})
