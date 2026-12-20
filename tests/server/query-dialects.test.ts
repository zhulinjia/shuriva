import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import Database from "better-sqlite3"
import { allExportFields, type Datasource, type TableInfo } from "../../server/datasources/contracts.js"
import { registerSqliteCalendar } from "../../server/datasources/adapters/sqlite-calendar.js"
import { describeCompiledQuery } from "../../server/datasources/query-details.js"
import { compileQuery } from "../../server/datasources/query.js"
import { querySchema } from "../../shared/schemas/workspace.js"
import type { TimeRange } from "../../shared/schemas/time-range.js"
import { localDay, shiftDay } from "../../shared/calendar-days.js"

const connection = { host: "localhost", database: "db", user: "reader", password: "", ssl: false }
const id = randomUUID()
const sqlite: Datasource = { id, engine: "sqlite", name: "local", config: { path: ":memory:" } }
const file: Datasource = { id, engine: "file", name: "file", config: {} }
const postgres: Datasource = { id, engine: "postgresql", name: "pg", config: { ...connection, port: 5432, schema: 'shop"data' } }
const mysql: Datasource = { id, engine: "mysql", name: "my", config: { ...connection, port: 3306 } }
const orders: TableInfo = {
    name: "orders",
    columns: [{ name: "id", type: "integer", primaryKeyPosition: 1 }, { name: "name", type: "text" }],
}

test("card periods bind both calendar boundaries without changing the saved query", t => {
    const now = new Date(2026, 0, 1, 1)
    t.mock.timers.enable({ apis: ["Date"], now })
    const start = localDay(now)
    const end = shiftDay(start, 1)
    const instants = [start, end].map(date => new Date(date + "T00:00:00").toISOString())
    const query = querySchema.parse({ id: "q", datasourceId: id, table: "orders", fields: ["id"] })
    for (const [source, type, expected] of [
        [sqlite, "DATETIME", [instants[0], start, instants[1], end]],
        [file, "DATE", [instants[0], start, instants[1], end]],
        [postgres, "timestamptz", instants], [postgres, "timestamp without time zone", [start, end]],
        [mysql, "datetime", [start, end]], [mysql, "timestamp", instants.map(date => Date.parse(date) / 1000)],
    ] as const) {
        const table = { ...orders, columns: [...orders.columns, { name: "at", type }] }
        const plan = compileQuery(source, query, [table], "count", [], { period: { field: "at", range: { type: "calendar", unit: "day" } } })
        assert.deepEqual(plan.parameters, expected)
        if (source === mysql && type === "timestamp") assert.match(plan.sql, /FROM_UNIXTIME\(\?\)/)
        assert.ok(!plan.sql.includes(start))
        assert.deepEqual(query.filters, [])
    }
})

test("DATE values participate at midnight, with an inclusive start and exclusive finish", t => {
    const db = new Database(":memory:")
    t.after(() => db.close())
    db.exec(`CREATE TABLE orders (id INTEGER PRIMARY KEY, placed DATE);
        INSERT INTO orders VALUES (1, '2026-12-19'), (2, '2026-12-20'), (3, '2026-12-21'), (4, NULL);`)
    const table = { ...orders, columns: [...orders.columns, { name: "placed", type: "DATE" }] }
    const query = querySchema.parse({ id: "q", datasourceId: id, table: "orders", fields: ["id"] })
    const options = (hour: number, count: number) => ({
        evaluatedAt: new Date(2026, 11, 20, hour).getTime(),
        period: { field: "placed", range: { type: "rolling", unit: "hour", count } as const },
    })
    for (const source of [sqlite, file]) {
        const read = (hour: number, count: number) => {
            const plan = compileQuery(source, query, [table], "rows", [], options(hour, count))
            return db.prepare(plan.sql).all(...plan.parameters)
        }
        assert.deepEqual(read(15, 24), [{ id: 2 }])
        assert.deepEqual(read(12, 2), [])
        assert.deepEqual(read(12, 12), [{ id: 2 }])
        assert.deepEqual(read(0, 24), [{ id: 1 }])
    }
    for (const source of [mysql, postgres]) {
        const plan = compileQuery(source, query, [table], "rows", [], options(15, 24))
        assert.match(plan.sql, source === postgres ? /CAST\("placed" AS TIMESTAMP\) >= \$1/ : /CAST\(.placed. AS DATETIME\(3\)\) >= \?/)
        assert.deepEqual(plan.parameters, ["2026-12-19 15:00:00.000", "2026-12-20 15:00:00.000"])
        assert.doesNotMatch(plan.sql, /2026/)
    }
})

test("one resolved window governs rows, totals, exports, grouping and detail intersections", t => {
    const db = new Database(":memory:")
    t.after(() => db.close())
    const table = { ...orders, columns: [...orders.columns, { name: "placed", type: "DATETIME" }] }
    const query = querySchema.parse({ id: "q", datasourceId: id, table: "orders", fields: ["id"] })
    const grouped = querySchema.parse({ ...query, fields: ["day", "events"], groupBy: ["day"],
        timeBucket: { field: "placed", as: "day", unit: "day" }, aggregates: [{ field: "id", fn: "count", as: "events" }] })
    db.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, placed DATETIME)")
    for (const value of ["2026-12-09 23:59:59.999", "2026-12-10", "2026-12-30 23:59:59.999", "2026-12-31",
        new Date(2026, 11, 10, 0, 1).toISOString(), null]) db.prepare("INSERT INTO orders (placed) VALUES (?)").run(value)
    registerSqliteCalendar(db)
    const run = ({ sql, parameters }: ReturnType<typeof compileQuery>) => db.prepare(sql).all(...parameters)
    const now = new Date(2026, 11, 20, 15).getTime()
    const options = (range: TimeRange, evaluatedAt = now) => ({ evaluatedAt, period: { field: "placed", range } })
    const selected = options({ type: "calendar", unit: "month", startDay: 10, endDay: 30 })
    const expected = [{ id: 2 }, { id: 3 }, { id: 5 }]
    assert.deepEqual(run(compileQuery(sqlite, query, [table], "rows", [], selected)), expected)
    assert.deepEqual(run(compileQuery(sqlite, query, [table], "rows", [], { ...selected, [allExportFields]: ["id"] })), expected)
    for (const mode of ["tableTotal", "count"] as const) {
        assert.deepEqual(run(compileQuery(sqlite, query, [table], mode, [], selected)), [{ count: 3 }])
    }
    assert.deepEqual(run(compileQuery(sqlite, query, [table], "rows", [], options(
        { type: "calendar", unit: "month", startDay: 31 }, new Date(2026, 1, 15).getTime()))), [])
    const chart = { range: { type: "fixed", from: "2026-12-09", to: "2026-12-10" } as const }
    assert.deepEqual(run(compileQuery(sqlite, grouped, [table], "rows", [], { ...selected, chart })),
        [{ day: "2026-12-10 00:00:00", events: 2 }])
    assert.deepEqual(run(compileQuery(sqlite, grouped, [table], "rows", [], { ...selected, chart: { ...chart, unit: "day" } })),
        [{ day: "2026-12-10", events: 2 }])
    const autoTable = querySchema.parse({ ...grouped, timeBucket: { field: "placed", as: "day" } })
    const recent = options({ type: "rolling", unit: "minute", count: 30 }, new Date(2026, 11, 10, 0, 15).getTime())
    const minutes = ["2026-12-09 23:59:00", "2026-12-10 00:00:00", "2026-12-10 00:01:00"].map(day => ({ day, events: 1 }))
    assert.deepEqual(run(compileQuery(sqlite, autoTable, [table], "rows", [], recent)), minutes)
    assert.deepEqual(run(compileQuery(sqlite, { ...autoTable, limit: 1, offset: 1 }, [table], "rows", [], recent)), [minutes[1]])
    assert.deepEqual(run(compileQuery(sqlite, autoTable, [table], "tableTotal", [], recent)), [{ count: 3 }])
    assert.equal(autoTable.timeBucket?.unit, undefined)
    const access = { tables: [{ name: "orders", columns: [{ name: "placed", filter: false }] }] }
    assert.throws(() => compileQuery(sqlite, grouped, [table], "rows", [], { ...selected, chart, access }))
})

test("SQLite bucketing and selection use the server time zone across midnight and DST", t => {
    const db = new Database(":memory:")
    const previous = process.env.TZ
    t.after(() => {
        if (previous === undefined) delete process.env.TZ
        else process.env.TZ = previous
        db.close()
    })
    process.env.TZ = "America/New_York"
    registerSqliteCalendar(db)
    const table = { ...orders, columns: [...orders.columns, { name: "placed", type: "TIMESTAMP" }] }
    db.exec(`CREATE TABLE orders(id INTEGER PRIMARY KEY, placed TIMESTAMP);
        INSERT INTO orders VALUES (1, '2026-12-20T23:30:00-05:00'), (2, '2026-07-20T23:30:00-04:00'),
            (3, '2026-12-21T05:00:00Z'), (4, '2026-07-21T04:00:00Z')`)
    const base = querySchema.parse({ id: "q", datasourceId: id, table: "orders", fields: ["id"] })
    const query = querySchema.parse({ ...base, fields: ["day", "events"], groupBy: ["day"],
        timeBucket: { field: "placed", as: "day", unit: "day" }, aggregates: [{ field: "id", fn: "count", as: "events" }] })
    for (const [day, key] of [["2026-12-20", 1], ["2026-07-20", 2]] as const) {
        const chart = { range: { type: "fixed", from: day, to: day } as const, unit: "hour" as const }
        const plan = compileQuery(sqlite, query, [table], "rows", [], { chart })
        const value = day + " 23:00:00"
        assert.deepEqual(db.prepare(plan.sql).all(...plan.parameters), [{ day: value, events: 1 }])
        const link = { query, params: { componentId: "timeline", chart, value } }
        const selected = compileQuery(sqlite, base, [table], "rows", [], { link })
        assert.deepEqual(db.prepare(selected.sql).all(...selected.parameters), [{ id: key }])
        const stale = { ...link, params: { ...link.params, value: shiftDay(day, -1) + " 23:00:00" } }
        assert.throws(() => compileQuery(sqlite, base, [table], "rows", [], { link: stale }), /超出/)
    }
})

test("dialects preserve quoted schemas, escaped LIKE patterns, detail parameters and the extra page row", () => {
    const query = querySchema.parse({
        id: "q", datasourceId: id, table: "orders", fields: ["name"],
        filters: [
            { field: "name", operator: "ne", value: null },
            { field: "name", operator: "contains", value: "A!%_" },
        ],
        limit: 8, offset: 3,
    })
    const localSql = 'SELECT "name" FROM "orders" WHERE "name" IS NOT NULL AND CAST("name" AS TEXT) ' +
        `LIKE ? ESCAPE '!' AND "id" = ? ORDER BY "id" LIMIT 9 OFFSET 3`
    const postgresSql = 'SELECT "name" FROM "shop""data"."orders" WHERE "name" IS NOT NULL AND CAST("name" AS TEXT) ' +
        `LIKE $1 ESCAPE '!' AND "id" = $2 ORDER BY "id" LIMIT 9 OFFSET 3`
    const mysqlSql = "SELECT /*+ MAX_EXECUTION_TIME(5000) */ `name` FROM `orders` WHERE `name` IS NOT NULL AND CAST(`name` AS CHAR) " +
        "LIKE ? ESCAPE '!' AND `id` = ? ORDER BY `id` LIMIT 9 OFFSET 3"
    for (const [source, sql] of [[sqlite, localSql], [file, localSql], [postgres, postgresSql], [mysql, mysqlSql]] as const) {
        const plan = compileQuery(source, query, [orders], "rows", [], { pageInfo: true, rowIdentity: { field: "id", value: 4 } })
        assert.deepEqual(plan, { sql, parameters: ["%A!!!%!_%", 4] })
    }
})

test("full exports use one bounded read with ordinary filters and ordering on every dialect", () => {
    const query = querySchema.parse({
        id: "q", datasourceId: id, table: "orders", fields: ["id", "name"], limit: 5, offset: 25,
        filters: [{ field: "id", operator: "gt", value: 0 }],
    })
    const options = { pageInfo: true, table: { pageSize: 10, sorts: [{ field: "name", direction: "desc" as const }] } }
    for (const source of [sqlite, file, postgres, mysql]) {
        const page = compileQuery(source, query, [orders], "rows", [], options)
        assert.equal(page.resultBudget, undefined)
        assert.match(page.sql, /LIMIT 11 OFFSET 25$/)
        const full = compileQuery(source, query, [orders], "rows", [], { ...options, [allExportFields]: ["name", "id"] })
        assert.equal(full.resultBudget, "tableExport")
        assert.equal(full.sql, page.sql.replace("LIMIT 11 OFFSET 25", "LIMIT 5001 OFFSET 0"))
        assert.deepEqual(full.parameters, [0])
        const restricted = { tables: [{ name: "orders", columns: [{ name: "name", export: false }] }] }
        assert.throws(() => compileQuery(source, query, [orders], "rows", [], {
            [allExportFields]: ["name"], access: restricted,
        }), { code: "forbidden" })
        assert.throws(() => compileQuery(source, { ...query, limit: 5001 }, [orders]), { code: "invalid_input" })
    }
})

test("unkeyed projections retain deterministic tie breakers across dialects", () => {
    const table = { name: "report", columns: [{ name: "label", type: "text" }] }
    const query = querySchema.parse({ id: "q", datasourceId: id, table: table.name, fields: ["label"] })
    const local = 'typeof("label"), CAST("label" AS BLOB)'
    for (const [source, order] of [
        [sqlite, local], [file, local], [postgres, 'CAST("label" AS TEXT) COLLATE "C"'], [mysql, "CAST(`label` AS BINARY)"],
    ] as const) {
        assert.ok(compileQuery(source, query, [table]).sql.endsWith(` ORDER BY ${order} LIMIT 50 OFFSET 0`))
    }
})

test("file lookups qualify columns and rowid, retain unmatched rows and cannot cross engines or sources", (t) => {
    const db = new Database(":memory:")
    t.after(() => db.close())
    db.exec(`
        CREATE TABLE orders(customer INTEGER);
        CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT);
        INSERT INTO orders VALUES (1), (2);
        INSERT INTO customers VALUES (1, 'A');
    `)
    const relation = { id: randomUUID(), fromTable: "orders", toTable: "customers", mappings: [{ from: "customer", to: "id" }] }
    const tables: TableInfo[] = [
        { name: "orders", rowidAlias: "rowid", columns: [{ name: "customer", type: "integer" }] },
        { name: "customers", columns: [{ name: "id", type: "integer" }, { name: "name", type: "text" }] },
    ]
    const query = querySchema.parse({
        id: "q", datasourceId: id, table: "orders", fields: ["customer", "label"],
        lookup: { relationId: relation.id, fields: [{ field: "name", as: "label" }] },
    })
    const plan = compileQuery(file, query, tables, "rows", [relation])
    // Every endpoint must be authorized before an inspection can expose its template.
    for (const [name, column] of [["orders", "customer"], ["customers", "id"]] as const) {
        const access = { tables: [{ name, columns: [{ name: column, filter: false }] }] }
        for (const mode of ["rows", "tableTotal"] as const) {
            let inspected = false
            assert.throws(() => compileQuery(file, query, tables, mode, [relation], {
                access, inspect: () => { inspected = true },
            }), { code: "forbidden" })
            assert.equal(inspected, false)
        }
    }
    assert.match(plan.sql, /ORDER BY s\."rowid"/)
    assert.deepEqual(db.prepare(plan.sql).all(), [
        { customer: 1, label: "A", __shuriva_lookup_matched: 1 },
        { customer: 2, label: null, __shuriva_lookup_matched: 0 },
    ])
    for (const source of [sqlite, postgres, mysql]) {
        assert.throws(() => compileQuery(source, query, tables, "rows", [relation]), { reason: "workspace_relation_unavailable" })
    }
    assert.throws(() => compileQuery({ ...file, id: randomUUID() }, query, tables), { reason: "workspace_datasource_mismatch" })
    assert.throws(() => compileQuery(file, { ...query, fields: [...query.fields, "missing"] }, tables, "rows", [relation]), {
        reason: "workspace_field_unavailable",
    })
})

test("inspection preserves driver placeholders without PostgreSQL connection qualifiers or argument values", () => {
    const query = querySchema.parse({
        id: "q", datasourceId: id, table: "orders", fields: ["name"],
        filters: [{ field: "name", operator: "eq", value: "private-value" }],
    })
    for (const source of [sqlite, file, postgres, mysql]) {
        let visible = false
        const compiled = compileQuery(source, query, [orders], "rows", [], { inspect: allowed => { visible = allowed } })
        const detail = describeCompiledQuery(source.engine, query, "rows", {}, compiled, visible)
        assert.equal(detail.sql, compileQuery(source, query, [orders]).sql.replace('"shop""data".', ""))
        assert.deepEqual(detail.parameters, [{ type: "string" }])
        assert.doesNotMatch(JSON.stringify(detail), /shop|private-value/)
    }
})

test("a scoped table in the second branch of a SQL union prevents disclosure of the enclosing template", () => {
    const sql = "SELECT name FROM orders UNION ALL SELECT name FROM archive"
    const query = querySchema.parse({ id: "q", datasourceId: id, table: "orders", fields: ["name"], sql })
    let visible = true
    const compiled = compileQuery(sqlite, query, [orders, { ...orders, name: "archive" }], "rows", [], { inspect: allowed => { visible = allowed },
        access: { tables: [{ name: "archive", row: { field: "name", value: "tenant" } }] },
    })
    const detail = describeCompiledQuery("sqlite", query, "rows", {}, compiled, visible)
    assert.equal(detail.sql, null)
    assert.deepEqual(detail.parameters, [])
})

test("inspection publishes visibility only after filters and row policies compile successfully", () => {
    const query = querySchema.parse({ id: "q", datasourceId: id, table: "orders", fields: ["name"] })
    for (const mode of ["rows", "count", "tableTotal"] as const) {
        const seen: boolean[] = []
        const inspect = (visible: boolean) => { seen.push(visible) }
        assert.throws(() => compileQuery(sqlite, { ...query, filters: [{ field: "id", operator: "gt", value: null }] },
            [orders], mode, [], { inspect }), { reason: "workspace_invalid_filter_operand" })
        assert.throws(() => compileQuery(sqlite, query, [orders], mode, [], {
            inspect, access: { tables: [{ name: "orders", row: { field: "missing", value: 1 } }] },
        }), { code: "forbidden" })
        assert.deepEqual(seen, [])
        compileQuery(sqlite, query, [orders], mode, [], { inspect })
        assert.deepEqual(seen, [true])
    }
})
