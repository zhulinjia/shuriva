import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import { DatasourceService } from "../../server/datasources/service.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { VERSION_READ_HEADER } from "../../shared/schemas/workspace-versions.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

const componentId = "table"
const endpoint = "/api/workspaces"
const preview = endpoint + "/preview"

async function setup(t: TestContext) {
    const { app, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const source = await createSource(cookie, "records", createSqliteFile("active", ["Ana", "Ana", "Ana", "Amy", "Ben"]))
    const headers = { ...WRITE_HEADERS, cookie }
    const query = {
        ...documentFor(source).queries[0], fields: ["id", "name"], limit: 1,
        sql: "SELECT id, name FROM records WHERE id > 1 ORDER BY id",
    }
    const control = { id: "person", field: "name", label: "姓名", valueType: "text", operator: "eq" }
    const table = { ...documentFor(source).components[0], controls: [control] }
    const document = workspaceDocumentSchema.parse({
        version: 3, title: "记录", queries: [query],
        components: [table, { id: "card", title: "指标", type: "count", queryId: "records" }],
    })
    const initialDocument = {
        ...document, title: "旧版", components: [{ ...table, controls: [{ ...control, defaultValue: "Ana" }] }],
    }
    const created = await app.inject({ method: "POST", url: endpoint, headers, payload: { document, initialDocument } })
    assert.equal(created.statusCode, 201, created.body)
    const { id, revision } = created.json<{ id: string; revision: number }>()
    const url = `${endpoint}/${id}/query`
    const versions = `${endpoint}/${id}/versions/query`
    const post = (url: string, payload: object, mode = "total") => app.inject({
        method: "POST", url, headers: {
            ...headers, "x-shuriva-page-info": mode, ...(url === versions && { [VERSION_READ_HEADER]: randomUUID() }),
        }, payload,
    })
    const total = async (url: string, body: object, expected: number) => {
        const result = await post(url, body)
        assert.equal(result.statusCode, 200, result.body)
        assert.equal(result.headers["cache-control"], "no-store")
        assert.deepEqual(result.json(), { total: expected })
    }
    return { app, source, query, table, document, revision, url, versions, post, total }
}

test("table totals use fixed, live and historical filters without counting only the page", async (t) => {
    const { source, query, table, document, revision, url, versions, post, total } = await setup(t)
    const body = { revision, componentId }
    const search = { fields: ["name"], value: "A" }
    const where = { join: "and", groups: [{ join: "and", rules: [{ field: "id", operator: "gte", values: [3] }] }] }
    const params = { table: { search, where } }
    await total(url, body, 4)
    await total(url, { ...body, params: { ...params, offset: 99, orderBy: { field: "name", direction: "asc" } } }, 2)
    await total(url, { ...body, params: { ...params, controls: { person: "Ben" } } }, 0)
    await total(preview, { document, componentId, params: { ...params, controls: { person: "Ana" } } }, 1)
    await total(versions, { ...body, targetRevision: 0 }, 2)
    await total(versions, { ...body, targetRevision: 0, params }, 1)
    await total(versions, { ...body, targetRevision: revision, params }, 2)
    await total(preview, { componentId, document: documentFor(source), params: { table: { search: { fields: ["name"], value: "Ana" } } } }, 3)
    const [page, size] = await Promise.all([post(url, body, "1"), post(url, body)])
    assert.deepEqual(page.json(), { rows: [{ id: 2, name: "Ana" }], hasMore: true, defaultSorts: [{ field: "id", direction: "asc" }] })
    assert.deepEqual(size.json(), { total: 4 })
    const projected = (change: object) => ({ ...document, queries: [{ ...query, ...change }], components: [table] })
    // A temporary sort overrides the SQL order without changing the default restored by the table.
    const explicit = await post(url, { ...body, params: { orderBy: { field: "id", direction: "desc" } } }, "1")
    assert.deepEqual(explicit.json(), { rows: [{ id: 5, name: "Ben" }], hasMore: true, defaultSorts: page.json().defaultSorts })
    await total(preview, { componentId, document: projected({ sql: "SELECT DISTINCT name FROM records WHERE id > 1", identity: undefined, fields: ["name"] }) }, 3)
    const groups = projected({
        fields: ["name", "times"], identity: undefined,
        sql: "SELECT name, COUNT(id) AS times FROM records WHERE id > 1 GROUP BY name HAVING COUNT(id) >= 1",
    })
    await total(preview, { componentId, document: groups }, 3)
    const onlyRepeated = { table: { where: { join: "and", groups: [
        { join: "and", rules: [{ field: "times", operator: "gt", values: [1] }] },
    ] } } }
    await total(preview, { componentId, document: groups, params: onlyRepeated }, 1)
})

test("table totals reject unauthenticated, non-table, stale and unbound requests", async (t) => {
    const { app, query, document, revision, url, versions, post } = await setup(t)
    const payload = { componentId, revision }
    assert.equal((await app.inject({
        method: "POST", url, headers: { ...WRITE_HEADERS, "x-shuriva-page-info": "total" }, payload,
    })).statusCode, 401)
    assert.equal((await post(url, { ...payload, revision: revision + 1 })).statusCode, 409)
    assert.equal((await post(versions, { ...payload, revision: revision + 1, targetRevision: 0 })).statusCode, 409)
    assert.equal((await post(url, { ...payload, componentId: "card" })).statusCode, 400)
    assert.equal((await post(preview, { document, componentId: "card" })).statusCode, 400)
    assert.equal((await post(preview, query)).statusCode, 400)
    for (const params of [
        { controls: { unbound: "value" } }, { rowKey: 1 }, { parent: { key: 2 } },
        { table: { search: { fields: ["status"], value: "active" } } },
        { table: { where: { join: "and", groups: [{ join: "or", rules: [{ field: "status", operator: "isNull" }] }] } } },
    ]) {
        const response = await post(url, { ...payload, params })
        assert.equal(response.statusCode, 400, response.body)
        assert.doesNotMatch(response.body, /"total"|"rows"/)
    }
})

test("driver count text must represent a nonnegative safe integer and never leaks extra fields", async (t) => {
    const { revision, url, post, total } = await setup(t)
    const body = { componentId, revision }
    const driver = t.mock.method(DatasourceService.prototype, "execute", async () => [{ count: "5", other: "private" }])
    await total(url, body, 5)
    for (const count of [null, "", -1, "1.5", "9007199254740993"]) {
        driver.mock.mockImplementation(async () => [{ count }])
        const result = await post(url, body)
        assert.equal(result.statusCode, 503, result.body)
        assert.doesNotMatch(result.body, /"rows"|"total"|9007199254740993/)
    }
})
