import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import Database from "better-sqlite3"
import { allExportFields, type Datasource, type TableInfo } from "../../server/datasources/contracts.js"
import { describeCompiledQuery } from "../../server/datasources/query-details.js"
import { compileQuery } from "../../server/datasources/query.js"
import { querySchema } from "../../shared/schemas/workspace.js"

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
