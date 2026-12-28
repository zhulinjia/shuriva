import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import test from "node:test"
import Database from "better-sqlite3"
import type { SourceAccess } from "../../shared/schemas/source-access.js"
import { compileDataset } from "../../server/datasources/sql/select.js"
import { ServiceError } from "../../server/errors.js"

const tables = [
    { name: "sales", columns: [
        { name: "id", type: "integer", nullable: false, primaryKeyPosition: 1 },
        { name: "created_at", type: "date" }, { name: "amount", type: "integer" },
        { name: "status", type: "text" }, { name: "secret", type: "text" },
    ] },
    { name: "invisible", columns: [{ name: "id", type: "integer" }] },
]
const access: SourceAccess = { version: 3, tables: [
    { name: "sales", columns: ["id", "created_at", "amount", "status"].map(readableField) },
] }

for (const engine of ["postgresql", "mysql", "sqlite", "file"] as const) {
    const compile = (query: string, params?: Record<string, string | number>, input?: Parameters<typeof compileDataset>[7]) =>
        compileDataset(query, tables, engine, [], "", access, params, input)
    test(engine + ": source allowlist applies to every reference; no hidden row predicate", () => {
        const rows = compile("SELECT id, amount FROM sales")
        assert.deepEqual(rows.parameters, [])
        assert.doesNotMatch(rows.sql, /WHERE/)
        assert.deepEqual(rows.identity, { table: "sales", field: "id", output: "id" })
        assert.equal(compile("SELECT id AS record_id FROM sales").identity?.output, "record_id")
        assert.equal(compile("SELECT DISTINCT id FROM sales").identity, undefined)
        assert.deepEqual(compile("SELECT DENSE_RANK() OVER (ORDER BY amount DESC) AS n FROM sales").parameters, [])
        assert.ok(compile("SELECT SUM(amount) AS total FROM sales WHERE amount > 3").inspection?.predicate)
        assert.equal(compile("SELECT id FROM sales LIMIT 1").inspection, undefined)
        assert.equal(compile("SELECT SUM(CASE WHEN amount > 3 THEN 1 ELSE 0 END) AS n FROM sales").inspection, undefined)
        const stats = compile("SELECT status, SUM(amount) AS total, COUNT(*) AS n FROM sales GROUP BY status ORDER BY total DESC")
        assert.deepEqual(stats.annotations, {
            dimensions: ["status"], measures: [{ as: "total", fn: "sum", field: "amount" }, { as: "n", fn: "countRows", field: "*" }],
        })
        assert.equal(stats.identity, undefined)
        for (const query of [
            "SELECT COUNT(*) AS n FROM invisible", "SELECT secret AS status FROM sales",
            "SELECT COUNT(secret) AS n FROM sales", "SELECT id FROM sales WHERE secret IS NULL",
            "SELECT COUNT(*) AS n FROM sales GROUP BY secret", "SELECT id FROM sales ORDER BY secret",
            "SELECT id FROM sales GROUP BY 1.0", "SELECT id FROM sales ORDER BY 1.0",
            "SELECT id AS status, COUNT(*) AS n FROM sales GROUP BY status",
            "SELECT SUM(amount) AS secret FROM sales HAVING secret > 0",
            "SELECT id FROM sales WHERE id IN (SELECT id FROM invisible)",
            "WITH a AS (SELECT secret AS x FROM sales) SELECT x FROM a",
            "SELECT id FROM sales UNION ALL SELECT id FROM invisible",
            "SELECT ROW_NUMBER() OVER (ORDER BY secret) AS n FROM sales",
            "SELECT SUM(status) AS total FROM sales", "SELECT id FROM sales; SELECT id FROM sales",
            "SELECT id FROM sales FOR UPDATE", "SELECT * FROM sales", "SELECT id,id FROM sales",
        ]) assert.throws(() => compile(query), e => e instanceof ServiceError && !e.message.includes("secret"), query)
    })

    test(engine + ": named bindings validate both directions and preserve occurrence order", () => {
        const query = "SELECT id FROM sales WHERE amount >= :min AND status = :label AND id > :min ORDER BY id LIMIT 3 OFFSET 2"
        const value = "it's :not_a_param"
        const result = compile(query, { min: 1, label: value })
        assert.deepEqual(result.parameters, [1, value, 1])
        assert.doesNotMatch(result.sql, /not_a_param|:min|:label/)
        assert.match(result.sql, /ORDER BY .* LIMIT 3 OFFSET 2$/i)
        assert.throws(() => compile(query, { min: 1 }), /参数/)
        assert.throws(() => compile(query, { min: 1, label: value, unused: 1 }), /参数/)
        assert.throws(() => compile(query, { min: Number.MAX_SAFE_INTEGER + 1, label: value }), /大整数/)
        const outer: unknown[] = ["a", "b", "c"]
        const sorted = compile("SELECT id FROM sales ORDER BY 1 DESC", {}, {
            table: "sales", predicate: bind => "amount >= " + bind(12),
            parentBind: value => {
                const position = outer.push(value)
                return engine === "postgresql" ? "$" + position : "?"
            },
        })
        assert.deepEqual(outer, ["a", "b", "c", 12])
        assert.deepEqual(sorted.parameters, [12])
        assert.deepEqual(sorted.order, [{ field: "id", direction: "desc" }])
        if (engine === "postgresql") assert.match(sorted.sql, /\$4/)
        assert.throws(() => compile("SELECT id FROM sales UNION ALL SELECT id FROM sales", {},
            { table: "sales", predicate: () => "1 = 1" }), /唯一/)
    })
}

test("the connection and explicit predicates determine visible rows, while column revocation covers all expressions", t => {
    const db = new Database(":memory:")
    t.after(() => db.close())
    db.exec(`CREATE TABLE sales (id INTEGER PRIMARY KEY, status TEXT, amount INTEGER);
        INSERT INTO sales VALUES (1, 'A', 100), (2, 'A', 200), (3, 'B', 400);
        CREATE VIEW store_a AS SELECT id, amount FROM sales WHERE status = 'A'`)
    const schema = [...tables, { name: "store_a", kind: "view" as const, columns: [{ name: "id", type: "integer" }, { name: "amount", type: "integer" }] }]
    function read(sql: string, grants = access) {
        const query = compileDataset(sql, schema, "sqlite", [], "", grants)
        return db.prepare(query.sql).all(...query.parameters)
    }
    const count = "SELECT COUNT(*) AS n FROM sales"
    assert.deepEqual(read(count), [{ n: 3 }])
    assert.deepEqual(read(count + " WHERE status = 'A'"), [{ n: 2 }])
    assert.deepEqual(read("SELECT amount FROM sales ORDER BY amount"), [{ amount: 100 }, { amount: 200 }, { amount: 400 }])
    assert.deepEqual(read("SELECT SUM(amount) AS total FROM sales"), [{ total: 700 }])
    const restricted = structuredClone(access)
    restricted.tables[0]!.columns = restricted.tables[0]!.columns.filter(c => c.name !== "amount")
    for (const sql of ["SELECT amount FROM sales", "SELECT amount + 1 AS n FROM sales", "SELECT SUM(amount) AS total FROM sales",
        "SELECT id FROM sales ORDER BY amount", "SELECT id FROM sales WHERE amount > 1"]) {
        assert.throws(() => read(sql, restricted), ServiceError, sql)
    }
    assert.deepEqual(read(count, restricted), [{ n: 3 }])
    const view: SourceAccess = { version: 3, tables: [{ name: "store_a", columns: [readableField("id")] }] }
    assert.deepEqual(read("SELECT COUNT(*) AS n FROM store_a", view), [{ n: 2 }])
    assert.throws(() => read(count, view), ServiceError)
})

test("SQL binding preserves outer join predicates and the order of filtering and limiting", t => {
    const db = new Database(":memory:")
    t.after(() => db.close())
    db.exec(`CREATE TABLE sales (id INTEGER PRIMARY KEY, status TEXT, amount INTEGER);
        CREATE TABLE groups_list (id INTEGER PRIMARY KEY);
        INSERT INTO groups_list VALUES (1), (2);
        INSERT INTO sales VALUES (1,'paid',1), (2,'paid',1), (3,'pending',2), (4,'pending',NULL)`)
    const schema = [...tables, { name: "groups_list", columns: [{ name: "id", type: "integer", primaryKeyPosition: 1 }] }]
    const grants = structuredClone(access)
    grants.tables.push({ name: "groups_list", columns: [readableField("id")] })
    const relations = [{ id: "sales_group", fromTable: "sales", toTable: "groups_list", mappings: [{ from: "amount", to: "id" }] }]
    function check(sql: string, expected: unknown[]) {
        assert.deepEqual(db.prepare(sql).all(), expected)
        const result = compileDataset(sql, schema, "sqlite", relations, "", grants)
        assert.deepEqual(db.prepare(result.sql).all(...result.parameters), expected)
    }
    const base = "SELECT COUNT(*) AS n, COUNT(s.id) AS matches_n FROM groups_list g LEFT JOIN sales s ON s.amount = g.id"
    check(base + " AND s.status = 'paid'", [{ n: 3, matches_n: 2 }])
    check(base + " WHERE s.status = 'paid'", [{ n: 2, matches_n: 2 }])
    check("SELECT id FROM sales WHERE status = 'paid' ORDER BY id DESC LIMIT 2", [{ id: 2 }, { id: 1 }])
    check("SELECT id FROM (SELECT id, status FROM sales ORDER BY id DESC LIMIT 2) AS recent WHERE status = 'paid'", [])
})

test("SQLite integer literals preserve storage class without applying numeric affinity to text columns", t => {
    const db = new Database(":memory:")
    t.after(() => db.close())
    db.exec(`CREATE TABLE sales (id INTEGER PRIMARY KEY, status TEXT);
        INSERT INTO sales VALUES (3, '01'), (4, '1'), (1, '1.0')`)
    for (const sql of [
        "SELECT SUM(id / 2) AS half, SUM(id / 2.0) AS real_half FROM sales",
        "SELECT id FROM sales WHERE id / 2 = 1",
        "SELECT id FROM sales WHERE status = 1",
        "SELECT CAST(1 AS TEXT) AS n FROM sales",
        "SELECT id * 2 AS product, (id + 1) * 2 AS grouped FROM sales",
        "SELECT id / 3 || 2 AS n, (id / 3) || 2 AS grouped FROM sales",
        "SELECT id = 3 > 2 AS n, (id = 3) > 2 AS grouped FROM sales",
        "SELECT status = '01' AND id = 3 OR id = 4 AS n, status = '01' AND (id = 3 OR id = 4) AS grouped FROM sales",
    ]) {
        const compiled = compileDataset(sql, tables, "sqlite", [], "", access)
        assert.deepEqual(db.prepare(compiled.sql).all(...compiled.parameters), db.prepare(sql).all())
    }
})

test("SQLite: dynamic controls bind below grouping and preserve the SQL's own filter and date axis", t => {
    const db = new Database(":memory:")
    t.after(() => db.close())
    db.exec(`CREATE TABLE sales (id INTEGER PRIMARY KEY, created_at DATE, amount INTEGER, status TEXT, secret TEXT);
        INSERT INTO sales VALUES (1,'2025-01-11',50,'ok','a'),(2,'2025-01-12',20,'ok','b'),
            (3,'2025-02-02',10,'other','c'),(4,'2025-02-22',2,'ok','d');`)
    const text = "SELECT DATE(created_at) AS d, SUM(amount) AS n FROM sales WHERE status = :status GROUP BY DATE(created_at) ORDER BY d"
    const bucket = { field: "created_at", as: "d", expression: "strftime('%Y-%m', created_at)" }
    const dataset = compileDataset(text, tables, "sqlite", [], "", access, { status: "ok" }, {
        table: "sales", bucket, predicate: bind => "amount > " + bind(5),
    })
    assert.doesNotMatch(dataset.sql, /SELECT \*/)
    assert.deepEqual(dataset.parameters, [5, "ok"])
    assert.deepEqual(db.prepare(dataset.sql).all(...dataset.parameters), [{ d: "2025-01", n: 70 }])
    assert.throws(() => compileDataset(text, tables, "sqlite", [], "", access, { status: "ok" }, {
        table: "sales", bucket: { ...bucket, field: "status" },
    }), /时间轴/)
})
