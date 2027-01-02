import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import test from "node:test"
import Database from "better-sqlite3"
import { compileQuery } from "../../server/datasources/query.js"
import { querySchema } from "../../shared/schemas/workspace.js"
import { tableQueryParamsSchema } from "../../shared/schemas/table-query.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

function exactFilter(field: string, value: unknown, options: object = {}) {
    const rule = value === null ? { field, operator: "isNull" } : { field, operator: "eq", exact: true, values: [value] }
    return { where: { join: "and", groups: [{ join: "and", rules: [{ ...rule, ...options }] }] } }
}

test("SQLite precise filters preserve timestamps, scalars and the saved SQL predicate", async (t) => {
    const { directory, app, login, createSource } = await createFixture(t)
    const path = join(directory, "exact-filters.sqlite")
    const db = new Database(path)
    try {
        db.exec(`
            CREATE TABLE events (id INTEGER PRIMARY KEY, stamp DATETIME, active BOOLEAN, amount DECIMAL, code BIGINT, scope TEXT);
            INSERT INTO events VALUES
                (1,'2026-01-02 13:20:11.123450',1,12.34567,9007199254740992,'visible'),
                (2,'2026-01-02 13:20:11.123451',1,12.34568,9007199254740993,'visible'),
                (3,'2026-01-02',0,12.34567,9007199254740992,'visible'),
                (4,NULL,NULL,NULL,NULL,'visible'),
                (5,'2026-01-02 13:20:11.123450',1,12.34567,9007199254740992,'private'),
                (6,1700000000,0,0,0,'visible');
        `)
    } finally {
        db.close()
    }
    const cookie = await login()
    const datasourceId = await createSource(cookie, "exact-filters", path)
    const fields = ["id", "stamp", "active", "amount", "code"]
    const query = {
        id: "base", table: "events", fields, datasourceId, operation: { id: "data.query", version: 2 }, identity: "id",
        sql: "SELECT id, stamp, active, amount, code FROM events WHERE scope = :scope ORDER BY id", parameters: { scope: "visible" },
    }
    const component = { id: "rows", title: "Events", type: "table", queryId: "base" }
    const document = { version: 3, title: "Events", queries: [query], components: [component] }
    const headers = { ...WRITE_HEADERS, cookie, "x-shuriva-page-info": "1" }
    const read = (table: object) => app.inject({
        method: "POST", url: "/api/workspaces/preview", headers,
        payload: { document, componentId: "rows", params: { table } },
    })
    const options = exactFilter("stamp", "2026-01-02 13:20:11.123450")
    const view = { name: "精确时间", columns: [{ field: "stamp", order: 0 }], options }
    const created = await app.inject({
        method: "POST", url: "/api/workspaces", headers,
        payload: { ...document, components: [{ ...component, views: [view] }] },
    })
    assert.equal(created.statusCode, 201, created.body)
    const { id, revision } = created.json()
    const loaded = await app.inject({ method: "GET", url: `/api/workspaces/${id}`, headers: { cookie } })
    assert.equal(loaded.statusCode, 200, loaded.body)
    const restored = loaded.json().document.components[0].views[0].options
    assert.deepEqual(restored, options)
    const page = await app.inject({
        method: "POST", url: `/api/workspaces/${id}/query`, headers,
        payload: { revision, componentId: "rows", params: { table: restored } },
    })
    assert.equal(page.statusCode, 200, page.body)
    assert.deepEqual(page.json<{ rows: { id: number }[] }>().rows.map((row) => row.id), [1])

    for (const [field, value, ids] of [
        ["stamp", "2026-01-02 13:20:11.123450", [1]], ["stamp", "2026-01-02 13:20:11.123451", [2]],
        ["stamp", "2026-01-02", [3]], ["stamp", null, [4]], ["stamp", 1700000000, [6]],
        ["active", 1, [1, 2]], ["active", 0, [3, 6]], ["amount", 12.34567, [1, 3]],
        ["code", "9007199254740992", [1, 3]], ["code", "9007199254740993", [2]],
    ] as const) {
        const result = await read(exactFilter(field, value))
        assert.equal(result.statusCode, 200, result.body)
        assert.deepEqual(result.json<{ rows: { id: number }[] }>().rows.map((row) => row.id), ids)
    }
    const byDay = await read(exactFilter("stamp", "2026-01-02", { exact: undefined }))
    assert.equal(byDay.json().rows.length, 3)
    for (const params of [
        exactFilter("scope", "private"), exactFilter("code", 2 ** 53), exactFilter("active", 2),
        exactFilter("code", 1, { operator: "gt" }), exactFilter("code", 1, { values: [1, 2] }), exactFilter("stamp", null, { exact: true }),
    ]) assert.equal((await read(params)).statusCode, 400)
})

test("PostgreSQL and MySQL filters bind exact timestamps and high precision numeric values", () => {
    const id = randomUUID()
    const query = querySchema.parse({ id: "events", table: "events", datasourceId: id, fields: ["item"], operation: { id: "data.query", version: 2 } as const, sql: "SELECT item FROM events" })
    const config = { database: "db", host: "localhost", port: 1, user: "user", password: "", ssl: false, schema: "public" }
    const compile = (engine: "postgresql" | "mysql", type: string, options: object) =>
        compileQuery({ id, name: "db", engine, config }, query, [{ name: "events", columns: [{ name: "item", type }] }],
            "rows", [], { table: tableQueryParamsSchema.parse(options) })
    const uuid = randomUUID()
    const identity = compile("postgresql", "uuid", exactFilter("item", uuid))
    assert.deepEqual(identity.parameters, [uuid])
    assert.match(identity.sql, /"item" = \$1/)
    assert.throws(() => compile("postgresql", "uuid", exactFilter("item", "malformed")))
    for (const engine of ["postgresql", "mysql"] as const) {
        const pg = engine === "postgresql"
        for (const [type, value] of [
            [pg ? "timestamp with time zone" : "datetime(6)", "2026-01-02 10:00:00.300012" + (pg ? "+08" : "")],
            ["bigint", "9007199254740993"], ["decimal(30,10)", "9007199254740993.1000000001"],
        ] as const) {
            const result = compile(engine, type, exactFilter("item", value))
            assert.deepEqual(result.parameters, [value])
            assert.ok(!result.sql.includes(value))
            if (!pg || type.startsWith("timestamp")) {
                const cast = pg ? "TEXT" : "CHAR"
                assert.ok(result.sql.replaceAll("`", '"').includes(`CAST("item" AS ${cast}) = ${pg ? "$1" : "?"}`))
            }
        }
    }
})
