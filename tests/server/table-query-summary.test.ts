import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import test from "node:test"
import Database from "better-sqlite3"
import { compileQuery } from "../../server/datasources/query.js"
import { querySchema } from "../../shared/schemas/workspace.js"
import { tableQueryParamsSchema } from "../../shared/schemas/table-query.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

function drill(field: string, value: unknown, options: object = {}) {
    const rule = value === null ? { field, operator: "isNull" } : { field, operator: "eq", exact: true, values: [value] }
    return { where: { join: "and", groups: [{ join: "and", rules: [{ ...rule, ...options }] }] } }
}

test("SQLite group drill-down preserves the original scalar and applies the saved row restriction", async (t) => {
    const { directory, app, login, createSource } = await createFixture(t)
    const path = join(directory, "drill.sqlite")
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
    const datasourceId = await createSource(cookie, "drill", path)
    const fields = ["id", "stamp", "active", "amount", "code"]
    const query = {
        id: "base", table: "events", fields, datasourceId, filters: [{ field: "scope", operator: "eq", value: "visible" }],
    }
    const component = { id: "rows", title: "Events", type: "table", queryId: "base" }
    const document = { version: 2, title: "Events", queries: [query], components: [component] }
    const read = (table: object) => app.inject({
        method: "POST", url: "/api/workspaces/preview", headers: { ...WRITE_HEADERS, cookie, "x-shuriva-page-info": "1" },
        payload: { document, componentId: "rows", params: { table } },
    })
    for (const field of fields.slice(1)) {
        const grouped = await read({ summary: { fn: "count", groupBy: field } })
        assert.equal(grouped.statusCode, 200, grouped.body)
        const { rows } = grouped.json<{ rows: { group: unknown; value: number }[] }>()
        assert.equal(rows.reduce((total, { value }) => total + value, 0), 5)
        if (field === "code") assert.deepEqual(rows.map(({ group }) => group), [null, 0, "9007199254740992", "9007199254740993"])
        for (const { group, value } of rows) {
            const result = await read(drill(field, group))
            assert.equal(result.statusCode, 200, result.body)
            const data = result.json<{ rows: Record<string, unknown>[] }>().rows
            assert.equal(data.length, value)
            assert.ok(data.every((row) => row[field] === group && row.id !== 5))
        }
    }
    const byDay = await read(drill("stamp", "2026-01-02", { exact: undefined }))
    assert.equal(byDay.json().rows.length, 3)
    for (const params of [
        drill("scope", "private"), drill("code", 2 ** 53), drill("active", 2),
        drill("code", 1, { operator: "gt" }), drill("code", 1, { values: [1, 2] }), drill("stamp", null, { exact: true }),
    ]) assert.equal((await read(params)).statusCode, 400)
})

test("PostgreSQL and MySQL drill-down binds exact timestamps and high precision numeric group values", () => {
    const id = randomUUID()
    const query = querySchema.parse({ id: "events", table: "events", datasourceId: id, fields: ["item"] })
    const config = { database: "db", host: "localhost", port: 1, user: "user", password: "", ssl: false, schema: "public" }
    const compile = (engine: "postgresql" | "mysql", type: string, options: object) =>
        compileQuery({ id, name: "db", engine, config }, query, [{ name: "events", columns: [{ name: "item", type }] }],
            "rows", [], { table: tableQueryParamsSchema.parse(options) })
    const uuid = randomUUID()
    const identity = compile("postgresql", "uuid", drill("item", uuid))
    assert.deepEqual(identity.parameters, [uuid])
    assert.match(identity.sql, /"item" = \$1/)
    assert.throws(() => compile("postgresql", "uuid", drill("item", "malformed")))
    for (const engine of ["postgresql", "mysql"] as const) {
        const pg = engine === "postgresql"
        for (const [type, value] of [
            [pg ? "timestamp with time zone" : "datetime(6)", "2026-01-02 10:00:00.300012" + (pg ? "+08" : "")],
            ["bigint", "9007199254740993"], ["decimal(30,10)", "9007199254740993.1000000001"],
        ] as const) {
            const grouped = compile(engine, type, { summary: { fn: "count", groupBy: "item" } })
            const result = compile(engine, type, drill("item", value))
            assert.deepEqual(result.parameters, [value])
            assert.ok(!result.sql.includes(value))
            if (!pg || type.startsWith("timestamp")) {
                const cast = pg ? "TEXT" : "CHAR"
                assert.ok(grouped.sql.replaceAll("`", '"').includes(`CAST(r."item" AS ${cast}) AS "group"`))
                assert.ok(result.sql.replaceAll("`", '"').includes(`CAST("item" AS ${cast}) = ${pg ? "$1" : "?"}`))
            }
        }
    }
})

test("summary reads retain saved and runtime constraints, ignore the visible page and aggregate the authorized projection", async (t) => {
    const { directory, app, login, createSource } = await createFixture(t)
    const path = join(directory, "table-summary.sqlite")
    const db = new Database(path)
    try {
        db.exec(`
            CREATE TABLE entries (id INTEGER PRIMARY KEY, "group" TEXT, "value" NUMERIC, scope TEXT);
            INSERT INTO entries VALUES
                (1, 'A', 1.5, 'visible'), (2, 'A', 1.5, 'visible'), (3, 'B', 1.0, 'visible'),
                (4, 'B', NULL, 'visible'), (5, 'A', 400.0, 'private'), (6, 'C', 100.0, 'visible');
        `)
    } finally {
        db.close()
    }
    const cookie = await login()
    const datasourceId = await createSource(cookie, "test", path)
    const query = {
        id: "base", table: "entries", fields: ["id", "group", "value"], datasourceId,
        filters: [{ field: "scope", operator: "eq", value: "visible" }], limit: 1,
    }
    const component = {
        id: "rows", title: "Summary", type: "table", queryId: "base",
        controls: [{ id: "range", label: "range", field: "id", operator: "range", valueType: "integer" }],
    }
    const document = { version: 2, title: "Entries", queries: [query], components: [component] }
    const headers = { ...WRITE_HEADERS, cookie }
    const saved = await app.inject({ method: "POST", url: "/api/workspaces", headers, payload: document })
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json()
    const url = `/api/workspaces/${id}/query`
    const where = { join: "or", groups: [{ join: "and", rules: [{ field: "id", operator: "lt", values: ["6"] }] }] }
    const read = (summary: object, settings = {}, controls = {}) => app.inject({
        method: "POST", url, headers, payload: {
            componentId: "rows", revision, params: { offset: 300, controls, table: { pageSize: 1, where, summary, ...settings } },
        },
    })
    const check = async (summary: object, expected: unknown, options = {}, controls = {}) => {
        const response = await read(summary, options, controls)
        assert.equal(response.statusCode, 200, response.body)
        assert.deepEqual(response.json(), { rows: [{ value: expected }], hasMore: false })
    }
    await check({ fn: "count" }, 4)
    await check({ fn: "distinct", field: "value" }, 2)
    await check({ fn: "sum", field: "value" }, 4)
    await check({ fn: "avg", field: "value" }, 1.5, { search: { fields: ["group"], value: "A" } })
    await check({ fn: "min", field: "id" }, 3, {}, { range: { from: 3 } })
    await check({ fn: "max", field: "group" }, "B")
    await check({ fn: "sum", field: "value" }, null, {}, { range: { from: 4 } })
    const grouped = await read({ fn: "sum", field: "value", groupBy: "group" })
    assert.deepEqual(grouped.json(), { rows: [{ group: "A", value: 3 }, { group: "B", value: 1 }], hasMore: false })
    for (const invalid of [
        { fn: "sum", field: "scope" }, { fn: "count", groupBy: "scope" }, { fn: "sum", field: "group" },
        { fn: "avg", field: "group" }, { fn: "count", field: "value" }, { fn: "distinct" }, { fn: "unknown" },
    ]) assert.equal((await read(invalid)).statusCode, 400)

    const total = (input: object) => app.inject({
        method: "POST", url: "/api/workspaces/preview", headers: { ...headers, "x-shuriva-page-info": "1" },
        payload: {
            document: { ...document, queries: [{ ...query, ...input }] }, componentId: "rows",
            params: { offset: 4, table: { pageSize: 1, summary: { fn: "count" } } },
        },
    })
    assert.deepEqual((await total({ fields: ["group"], distinct: true })).json(), { rows: [{ value: 3 }], hasMore: false })
    const projected = await total({
        fields: ["group", "amount"], groupBy: ["group"], aggregates: [{ field: "value", fn: "sum", as: "amount" }],
        having: [{ field: "amount", operator: "gte", value: 3 }],
    })
    assert.equal(projected.statusCode, 200, projected.body)
    assert.deepEqual(projected.json(), { rows: [{ value: 2 }], hasMore: false })

    const seed = new Database(path)
    try {
        seed.exec(`WITH RECURSIVE n(v) AS (VALUES (1) UNION ALL SELECT v+1 FROM n WHERE v<201)
            INSERT INTO entries ("group","value",scope) SELECT 'G' || v, 5, 'visible' FROM n`)
    } finally {
        seed.close()
    }
    const many = await read({ fn: "count", groupBy: "group" }, { where: undefined })
    assert.equal(many.statusCode, 200, many.body)
    assert.equal(many.json().rows.length, 200)
    assert.equal(many.json().hasMore, true)
})

test("dialects qualify and quote summary aliases over an unpaged subquery", () => {
    const id = randomUUID()
    const quoteName = 'note"code'
    const query = querySchema.parse({
        id: "result", table: "lines", datasourceId: id, fields: [quoteName, "group"], offset: 1000, limit: 25,
    })
    const table = tableQueryParamsSchema.parse({
        search: { fields: ["group"], value: "confirmed" }, summary: { fn: "distinct", field: quoteName, groupBy: "group" },
    })
    const config = { database: "db", host: "localhost", port: 1, user: "user", password: "", ssl: false, schema: "public" }
    for (const engine of ["postgresql", "mysql"] as const) {
        const { sql, parameters } = compileQuery({ id, name: "db", engine, config }, query,
            [{ name: "lines", columns: [{ name: quoteName, type: "text" }, { name: "group", type: "text" }] }],
            "rows", [], { table, pageInfo: true })
        assert.ok(sql.includes(engine === "postgresql" ? 'COUNT(DISTINCT r."note""code")' : 'COUNT(DISTINCT r.`note"code`)'))
        assert.match(sql.replaceAll("`", '"'), /GROUP BY r\."group" ORDER BY r\."group" LIMIT 201$/)
        assert.doesNotMatch(sql, /OFFSET|confirmed/)
        assert.deepEqual(parameters, ["%confirmed%"])
    }
})
