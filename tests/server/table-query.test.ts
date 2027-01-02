import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import test from "node:test"
import Database from "better-sqlite3"
import { compileQuery } from "../../server/datasources/query.js"
import { SharedReads } from "../../server/workspaces/shared-reads.js"
import { tableQueryParamsSchema, type TableFilterRule } from "../../shared/schemas/table-query.js"
import { exportRequestSchema, refundRequestSchema, workflowPageSupported } from "../../shared/schemas/workflow.js"
import { querySchema, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { VERSION_READ_HEADER } from "../../shared/schemas/workspace-versions.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

function filter(field: string, operator: TableFilterRule["operator"], ...values: (string | number | boolean)[]) {
    return { join: "and" as const, groups: [{ join: "and" as const, rules: [{ field, operator, values }] }] }
}

test("table reads apply server filters, sort priority and page size without broadening the saved query or history", async (t) => {
    const { directory, app, login, createSource } = await createFixture(t)
    const path = join(directory, "table-query.sqlite")
    const db = new Database(path)
    try {
        db.exec(`
            CREATE TABLE records(id INTEGER PRIMARY KEY, name TEXT, status TEXT, amount NUMERIC, placed DATETIME, scope TEXT);
            INSERT INTO records VALUES
              (1, 'a%_!', 'x', 10.5, '2026-06-01 23:59:59', 'visible'),
              (2, 'abc!', 'x', 10.5, '2026-06-02 08:10:00', 'visible'),
              (3, NULL, 'y', 12.0, NULL, 'visible'),
              (4, '', 'z', 11.5, '2026-06-02 00:00:00', 'visible'),
              (5, 'a%_!', 'x', 11.0, '2026-06-01 10:00:00', 'excluded'),
              (9007199254740993, 'other', 'x', 2.5, NULL, 'visible');
        `)
    } finally {
        db.close()
    }
    const cookie = await login()
    const datasourceId = await createSource(cookie, "test", path)
    const headers = { ...WRITE_HEADERS, cookie, "x-shuriva-page-info": "1" }
    const query = {
        id: "records",
        table: "records",
        datasourceId,
        fields: ["id", "name", "status", "amount", "placed"],
        filters: [],
        limit: 1,
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT id, name, status, amount, placed FROM records WHERE scope = :p0",
        identity: "id",
        parameters: {"p0":"visible"},
    }
    const table = {
        id: "table", title: "Records", type: "table", queryId: "records",
        controls: [{ id: "state", label: "Status", field: "status", operator: "eq", valueType: "text" }],
    }
    const document = workspaceDocumentSchema.parse({
        version: 3, title: "Table", queries: [query],
        components: [table, { id: "total", title: "Count", type: "count", queryId: "records" }],
    })
    const endpoint = "/api/workspaces"
    const post = (url: string, payload: object) => app.inject({
        method: "POST", url, payload,
        headers: url.endsWith("/versions/query") ? { ...headers, [VERSION_READ_HEADER]: randomUUID() } : headers,
    })
    const created = await post(endpoint, document)
    assert.equal(created.statusCode, 201, created.body)
    const { id, revision } = created.json()
    const url = `${endpoint}/${id}/query`
    const componentId = "table"
    const read = (table: object, extra = {}) => post(url, { revision, componentId, params: { table, ...extra } })
    function result(response: Awaited<ReturnType<typeof read>>) {
        assert.equal(response.statusCode, 200, response.body)
        const { rows, hasMore } = response.json<{ rows: { id: number | string }[]; hasMore: boolean }>()
        return [rows.map(({ id }) => id), hasMore]
    }
    const params = {
        pageSize: 2,
        sorts: [{ field: "amount", direction: "desc" }, { field: "id", direction: "desc" }],
        where: {
            join: "or",
            groups: [
                { join: "and", rules: [
                    { field: "amount", operator: "between", values: ["10.5", "12"] },
                    { field: "status", operator: "in", values: ["x", "z"] },
                ] },
                { join: "or", rules: [{ field: "name", operator: "isNull" }] },
            ],
        },
    }
    assert.deepEqual(result(await read(params)), [[3, 4], true])
    assert.deepEqual(result(await read(params, { offset: 2 })), [[2, 1], false])
    assert.deepEqual(result(await read(params, { controls: { state: "x" } })), [[2, 1], false])
    assert.deepEqual(result(await post(endpoint + "/preview", { document, componentId, params: { table: params } })), [[3, 4], true])
    assert.deepEqual(result(await post(`${endpoint}/${id}/versions/query`, {
        revision, targetRevision: revision, componentId, params: { table: params },
    })), [[3, 4], true])
    assert.deepEqual(result(await read({ search: { fields: ["amount", "name"], value: "%_!" } })), [[1], false])
    assert.deepEqual(result(await read({ search: { fields: ["amount", "name"], value: "11.5" } })), [[4], false])
    assert.deepEqual(result(await read({ where: filter("name", "eq", "") })), [[4], false])
    assert.deepEqual(result(await read({ where: filter("name", "notContains", "!"), pageSize: 5 })), [[4, "9007199254740993"], false])
    assert.deepEqual(result(await read({ where: filter("id", "eq", "9007199254740993") })), [["9007199254740993"], false])
    assert.deepEqual(result(await read({ where: filter("placed", "between", "2026-06-01", "2026-06-01") })), [[1], false])
    assert.deepEqual(result(await read({ pageSize: 5, where: filter("placed", "eq", "2026-06-02") })), [[2, 4], false])
    assert.deepEqual(result(await read({ where: filter("status", "notIn", "x", "z") })), [[3], false])
    assert.deepEqual(result(await post(url, { revision, componentId })), [[1], true])
    assert.equal((await post(url, { revision, componentId: "total", params: { table: params } })).statusCode, 400)
    assert.equal((await post(endpoint + "/preview", {
        document: { ...documentFor(datasourceId), version: 1 }, componentId, params: { table: { pageSize: 10 } },
    })).statusCode, 400)
    assert.equal((await read(params, { orderBy: { field: "name", direction: "desc" } })).statusCode, 400)
    // The retired table operations must be rejected, never silently converted to a regular read.
    for (const obsolete of [
        { pageSize: 5, summary: { fn: "count" } },
        { pageSize: 5, summary: { fn: "sum", field: "amount", groupBy: "status" } },
    ]) {
        const params = { table: obsolete }
        assert.equal((await read(obsolete)).statusCode, 400)
        assert.equal((await post(endpoint + "/preview", { document, componentId, params })).statusCode, 400)
        assert.equal((await post(`${endpoint}/${id}/versions/query`, {
            revision, targetRevision: revision, componentId, params,
        })).statusCode, 400)
    }
    assert.deepEqual((await post(url, { revision, componentId: "total" })).json().rows, [{ count: 5 }])
    for (const wrong of [
        { search: { fields: ["id", "scope"], value: "visible" } },
        { sorts: [{ field: "id", direction: "asc" }, { field: "scope", direction: "desc" }] },
        { where: filter("scope", "isNull") }, { where: filter("placed", "eq", "2026-02-30") },
        { where: filter("id", "eq", 1.5) }, { where: filter("amount", "between", 2, 1) },
    ]) assert.equal((await read(wrong)).statusCode, 400)

    const grouped = {
        ...query, fields: ["status", "total"], identity: undefined,
        sql: "SELECT status, SUM(amount) AS total FROM records WHERE scope = :p0 GROUP BY status HAVING SUM(amount) > 11",
    }
    const aggregated = await post(endpoint + "/preview", {
        document: { ...document, queries: [grouped], components: [table] }, componentId,
        params: { table: { sorts: [{ field: "total", direction: "desc" }], where: filter("total", "between", "11.5", "12") } },
    })
    assert.equal(aggregated.statusCode, 200, aggregated.body)
    assert.deepEqual(aggregated.json(), { rows: [{ status: "y", total: 12 }], hasMore: true })
})

test("table options bound search, sorting, filters and action inputs", () => {
    const sort = { field: "id", direction: "desc" }
    for (const table of [
        {}, { pageSize: 0 }, { pageSize: 201 }, { sorts: [sort, sort] },
        { sorts: [{ field: "id", direction: "unknown" }] }, { search: { fields: ["a", "a"], value: "%" } },
        { where: filter("a", "in") }, { where: filter("id", "in", ...Array(51).fill("a")) },
        { where: filter("a", "between", "missing") }, { where: filter("a", "notNull", "") },
        { where: { join: "and", groups: Array(3).fill(filter("id", "in", ...Array(50).fill("a")).groups[0]) } },
    ]) assert.equal(tableQueryParamsSchema.safeParse(table).success, false)
    assert.ok(workflowPageSupported({ pageSize: 5, search: undefined, where: undefined, sorts: undefined }))
    const invalid = [{}, { pageSize: 0 }, { pageSize: 201 }, { pageSize: 1.5 },
        { pageSize: 5, search: { fields: ["buyer"], value: "A" } }, { pageSize: 5, sorts: [{ field: "id", direction: "desc" as const }] }]
    for (const table of [undefined, { pageSize: 1 }, { pageSize: 200 }, ...invalid]) {
        const action = { revision: 1, params: { table }, idempotencyKey: randomUUID() }
        const supported = !table || !invalid.includes(table)
        assert.equal(workflowPageSupported(table), supported)
        assert.equal(exportRequestSchema.safeParse(action).success, supported)
        assert.equal(refundRequestSchema.safeParse({ ...action, key: 1 }).success, supported)
    }
})

test("SQL dialects bind values in order and sort by output names before the unique key", () => {
    const id = randomUUID()
    const query = querySchema.parse({
        id: "q",
        datasourceId: id,
        table: "items",
        fields: ["id", "score", "label"],
        filters: [],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT id, score, label FROM items WHERE id > :p0",
        parameters: {"p0":0},
    })
    const tables = [{ name: "items", columns: [
        { name: "id", type: "integer", primaryKeyPosition: 1 }, { name: "score", type: "integer" }, { name: "label", type: "text" },
    ] }]
    const table = tableQueryParamsSchema.parse({
        pageSize: 7, search: { fields: ["score", "label"], value: "%_!" },
        where: filter("score", "in", "21", "22"), sorts: [{ field: "score", direction: "desc" }, { field: "label", direction: "asc" }],
    })
    const config = { database: "db", host: "localhost", port: 1, user: "user", password: "", ssl: false, schema: "public" }
    for (const engine of ["postgresql", "mysql"] as const) {
        const { sql, parameters } = compileQuery({ id, name: "db", engine, config }, query, tables, "rows", [], { table })
        assert.deepEqual(parameters, [0, "%!%!_!!%", "%!%!_!!%", 21, 22])
        assert.match(sql.replaceAll("`", '"'), /ORDER BY "score" DESC, "label" ASC, .*"id".* LIMIT 7 OFFSET 0$/)
        const total = compileQuery({ id, name: "db", engine, config }, query, tables, "tableTotal", [], { table })
        assert.deepEqual(total.parameters, parameters)
        assert.match(total.sql, /COUNT\(\*\)/)
        assert.doesNotMatch(total.sql, /LIMIT|OFFSET|ORDER BY/)
        assert.throws(() => compileQuery({ id, name: "db", engine, config }, query, tables, "count", [], { table }))
        if (engine === "postgresql") assert.match(sql, /IN \(\$4, \$5\)/)
        else assert.equal(sql.match(/\?/g)?.length, 5)
    }
})

test("in-flight reads only share identical table runtime parameters", async () => {
    const datasourceId = randomUUID()
    const query = querySchema.parse(documentFor(datasourceId).queries[0])
    let requests = 0
    const reads = new SharedReads({
        getPublic: () => ({ id: datasourceId, name: "db", engine: "sqlite" }),
        describe: async () => ({
            tables: [], warnings: [], preferences: { revision: 1, access: { version: 3, tables: [] }, relations: [], tables: [] },
        }),
        execute: async (_, __, options) => {
            requests++
            return [{ name: options?.table?.search?.value ?? null }]
        },
    })
    const read = (value: string) => reads.execute(query, "rows", { table: { search: { fields: ["name"], value } } })
    assert.deepEqual(await Promise.all([read("A"), read("B"), read("A")]), [[{ name: "A" }], [{ name: "B" }], [{ name: "A" }]])
    assert.equal(requests, 2)
})
