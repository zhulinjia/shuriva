import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import Database from "better-sqlite3"
import type { Datasource, TableInfo } from "../../server/datasources/contracts.js"
import { registerSqliteCalendar } from "../../server/datasources/adapters/sqlite-calendar.js"
import { parseFilterValue, validateFixedFilters } from "../../server/datasources/filter-values.js"
import { compileQuery } from "../../server/datasources/query.js"
import { getControlFilters } from "../../server/workspaces/filter-values.js"
import { querySchema, type WorkspaceControl, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { tableQueryParamsSchema } from "../../shared/schemas/table-query.js"

const id = randomUUID()
const config = { host: "localhost", database: "db", user: "reader", password: "", ssl: false }
const mysql: Datasource = { id, engine: "mysql", name: "my", config: { ...config, port: 3306 } }
const postgres: Datasource = { id, engine: "postgresql", name: "pg", config: { ...config, port: 5432, schema: "public" } }
const sqlite: Datasource = { id, engine: "sqlite", name: "memory", config: { path: ":memory:" } }
const orders: TableInfo = { name: "orders", columns: [
    { name: "id", type: "bigint", primaryKeyPosition: 1 }, { name: "customer", type: "bigint", unsigned: true },
    { name: "amount", type: "DECIMAL(40,20)" }, { name: "code", type: "varchar(80)" },
    { name: "state", type: "enum", enumValues: ["paid", "void"] }, { name: "token", type: "uuid" },
    { name: "placed", type: "timestamp" }, { name: "wall", type: "datetime(6)" },
] }
const base = querySchema.parse({ id: "q", datasourceId: id, table: orders.name, fields: ["id", "amount", "customer"], operation: { id: "data.query", version: 2 }, sql: "SELECT id, amount, customer FROM orders", inputs: orders.columns.map(c => c.name) })
type Filters = WorkspaceQuery["filters"]

function control(field: string, valueType: WorkspaceControl["valueType"], operator: WorkspaceControl["operator"],
    raw: unknown, source = mysql) {
    return getControlFilters({ id: "c", label: field, field, operator, valueType }, raw, source.engine)
}

function plan(filters: Filters, source = mysql) {
    return compileQuery(source, { ...base, filters }, [orders])
}

function between(field: string, from: string, to: string) {
    const rules = [{ field, operator: "between", values: [from, to] }]
    const table = tableQueryParamsSchema.parse({ where: { join: "and", groups: [{ join: "and", rules }] } })
    return compileQuery(mysql, base, [orders], "rows", [], { table })
}

test("MySQL exact BIGINT controls bind signed and unsigned limits without broadening primary key access", () => {
    const from = "9007199254740992"
    const to = "9007199254740993"
    const maximum = "18446744073709551615"
    const filters = [
        ...control("id", "integer", "range", { from, to }),
        ...control("customer", "integer", "eq", maximum),
        ...control("code", "text", "eq", "000123"),
    ]
    validateFixedFilters(filters, orders, "mysql")
    const compiled = plan(filters)
    assert.deepEqual(compiled.parameters, [from, to, maximum, "000123"])
    assert.equal(compiled.sql.match(/CAST\(\? AS DECIMAL\(65,0\)\)/g)?.length, 3)
    assert.doesNotMatch(compiled.sql, /9007199|000123|1844674/)
    assert.deepEqual(between("id", from, to).parameters, [from, to])
    assert.throws(() => control("id", "integer", "range", { from: to, to: from }))
    assert.throws(() => parseFilterValue(to, "integer", "mysql"))
    for (const [field, value] of [["id", "9223372036854775808"], ["customer", "-1"], ["customer", "18446744073709551616"]] as const) {
        const filters: Filters = [{ field, operator: "eq", value }]
        assert.throws(() => validateFixedFilters(filters, orders, "mysql"))
        assert.throws(() => plan(filters))
    }
})

test("DECIMAL bounds stay distinct beyond binary precision and cannot silently round or overflow", () => {
    const from = "9007199254740993.10000000000000000001"
    const to = "9007199254740993.10000000000000000002"
    const filters = control("amount", "number", "range", { from, to })
    validateFixedFilters(filters, orders, "mysql")
    const compiled = plan(filters)
    assert.deepEqual(compiled.parameters, [from, to])
    assert.equal(compiled.sql.match(/CAST\(\? AS DECIMAL\(65,20\)\)/g)?.length, 2)
    assert.deepEqual(between("amount", from, to).parameters, [from, to])
    assert.throws(() => between("amount", to, from))
    assert.throws(() => control("amount", "number", "range", { from: to, to: from }))
    assert.deepEqual(plan(filters, postgres).parameters, [from, to])
    assert.deepEqual(plan(control("amount", "number", "eq", 12.5)).parameters, ["12.5"])
    assert.deepEqual(plan(control("amount", "number", "eq", "-123e-4")).parameters, ["-0.0123"])
    assert.throws(() => control("amount", "number", "eq", 0.12345678901234568))
    for (const value of ["1e65", "1e-31", "123.45junk"]) {
        assert.throws(() => plan([{ field: "amount", operator: "eq", value }]))
    }
    for (const [field, type] of [["amount", "number"], ["id", "integer"]] as const) {
        assert.throws(() => control(field, type, "eq", 2 ** 53))
        assert.throws(() => plan([{ field, operator: "eq", value: 2 ** 53 }]))
    }
})

test("UUID and enum require valid text equality while ordinary text keeps leading zeros", () => {
    const token = randomUUID()
    for (const [source, field, value, invalid] of [[postgres, "token", token, "x"], [mysql, "state", "paid", "unknown"]] as const) {
        const filters = control(field, "text", "eq", value, source)
        validateFixedFilters(filters, orders, source.engine)
        assert.deepEqual(plan(filters, source).parameters, [value])
        assert.throws(() => plan(control(field, "text", "eq", invalid, source), source))
        assert.throws(() => plan(control(field, "text", "contains", value, source), source))
        assert.throws(() => validateFixedFilters([{ field, operator: "gt", value }], orders, source.engine))
    }
    assert.deepEqual(plan(control("code", "text", "eq", " 00001 ")).parameters, [" 00001 "])
    const rules = [{ field: "token", operator: "eq", exact: true, values: [token] }]
    const table = tableQueryParamsSchema.parse({ where: { join: "and", groups: [{ join: "and", rules }] } })
    const selected = compileQuery(sqlite, { ...base, sql: "SELECT token FROM orders", fields: ["token"] }, [orders], "rows", [], { table })
    assert.deepEqual(selected.parameters, [token])
})

test("day controls include the last instant, respect field permissions and intersect existing precise periods", t => {
    const db = new Database(":memory:")
    t.after(() => db.close())
    registerSqliteCalendar(db)
    db.exec(`CREATE TABLE orders(id INTEGER PRIMARY KEY, placed TIMESTAMP);
        INSERT INTO orders VALUES (1, '2026-12-18 23:59:59.999'), (2, '2026-12-19 00:00:00'),
            (3, '2026-12-19 23:59:59.999999'), (4, '2026-12-20 00:00:00'), (5, NULL)`)
    const day = "2026-12-19"
    const eq = control("placed", "date", "eq", day, sqlite)
    const range = control("placed", "date", "range", { from: day, to: day }, sqlite)
    const read = (filters: Filters) => {
        const compiled = compileQuery(sqlite, { ...base, sql: "SELECT id FROM orders", fields: ["id"], filters }, [orders])
        return db.prepare(compiled.sql).all(...compiled.parameters)
    }
    assert.deepEqual(read(eq), [{ id: 2 }, { id: 3 }])
    assert.deepEqual(read(range), read(eq))
    const access = { version: 3 as const, tables: [{ name: "orders", columns: [readableField("id")] }] }
    assert.throws(() => compileQuery(sqlite, { ...base, filters: eq }, [orders], "rows", [], { access }), { code: "forbidden" })
    const period = { field: "placed", range: { type: "fixed", from: day, to: day } } as const
    const precise = compileQuery(mysql, base, [orders], "rows", [], { period })
    assert.equal(precise.calendarZone, undefined)
    const combined = compileQuery(mysql, { ...base, filters: eq }, [orders], "rows", [], { period })
    assert.deepEqual(combined.parameters, [day, ...precise.parameters])
    assert.ok(combined.calendarZone)
    assert.match(combined.sql, /DATE\(.placed.\) = \? AND .placed. >= FROM_UNIXTIME\(\?\)/)
    const wall = plan(control("wall", "date", "eq", day))
    assert.equal(wall.calendarZone, undefined)
    assert.match(wall.sql, /DATE\(.wall.\) = \?/)
    assert.match(plan(range, postgres).sql, /CAST\("placed" AS DATE\) <= \$2/)
    assert.throws(() => plan([{ field: "placed", operator: "eq", value: "2026-02-29" }]))
})
