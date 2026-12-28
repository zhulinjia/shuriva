import { readableField } from "./fixtures/native-query.js"
import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import Database from "better-sqlite3"
import type { Client } from "pg"
import type { Connection, RowDataPacket } from "mysql2/promise"
import type { Datasource } from "../server/datasources/contracts.js"
import { SourceAccess } from "../server/datasources/adapters/source-access.js"
import { compileDataset } from "../server/datasources/sql/select.js"
import { ServiceError } from "../server/errors.js"

type TemporaryDatabases = {
    temporaryDirectory(resources: AsyncDisposableStack): string
    startPostgres(resources: AsyncDisposableStack, root: string, bin: string):
        Promise<{ admin: Client; config: Extract<Datasource, { engine: "postgresql" }>["config"] }>
    startMysql(resources: AsyncDisposableStack, root: string, bin: string):
        Promise<{ admin: Connection; config: Extract<Datasource, { engine: "mysql" }>["config"] }>
}

const schema = [
    "CREATE TABLE regions (id INTEGER PRIMARY KEY, label VARCHAR(20) NOT NULL)",
    "CREATE TABLE sales (id INTEGER PRIMARY KEY, region_id INTEGER, created_at DATE NOT NULL, amount INTEGER, FOREIGN KEY(region_id) REFERENCES regions(id))",
    "INSERT INTO regions VALUES (1,'East'),(2,'West'),(3,'North')",
    "INSERT INTO sales VALUES (1,1,'2025-03-01',20),(2,1,'2025-03-02',10),(3,2,'2025-04-02',45),(4,2,'2025-04-03',5)",
]
const months = {
    postgresql: "TO_CHAR(DATE_TRUNC('month',created_at),'YYYY-MM')",
    mysql: "DATE_FORMAT(created_at,'%Y-%m')",
    sqlite: "STRFTIME('%Y-%m',created_at)",
}

async function mysqlStatementCounters(connection: Connection) {
    const [rows] = await connection.query<RowDataPacket[]>("SHOW GLOBAL STATUS WHERE Variable_name IN ('Com_stmt_execute','Prepared_stmt_count')")
    return rows.map(row => [row.Variable_name, row.Value])
}

test("native SQL prepare, cancellation, invalid statement recovery, metadata and repeated execution", async t => {
    const helpers = new URL("../scripts/temporary-databases.mjs", import.meta.url)
    const { temporaryDirectory, startPostgres, startMysql }: TemporaryDatabases = await import(helpers.href)
    const resources = new AsyncDisposableStack()
    t.after(() => resources.disposeAsync())
    const root = temporaryDirectory(resources)
    const driver = new SourceAccess({ dataDir: root })
    const pgBin = process.env.SHURIVA_PG_BIN
    const mysqlBin = process.env.SHURIVA_MYSQL_BIN
    assert.ok(pgBin && mysqlBin, "Set SHURIVA_PG_BIN and SHURIVA_MYSQL_BIN to temporary server binary directories")
    const postgres = await startPostgres(resources, root, pgBin)
    const mysql = await startMysql(resources, root, mysqlBin)
    resources.defer(() => driver.close())
    const file = join(root, "sales.sqlite")
    const sqlite = new Database(file)
    try {
        t.diagnostic("SQLite " + sqlite.prepare<[], { version: string }>("SELECT sqlite_version() AS version").get()!.version)
        for (const statement of schema) {
            sqlite.exec(statement)
            await postgres.admin.query(statement)
            await mysql.admin.query(statement)
        }
    } finally { sqlite.close() }
    await postgres.admin.query("GRANT SELECT ON public.regions, public.sales TO reader")
    await mysql.admin.query("GRANT SELECT ON acceptance.* TO 'reader'@'127.0.0.1'")
    const sources = [
        { engine: "postgresql", config: postgres.config },
        { engine: "mysql", config: mysql.config },
        { engine: "sqlite", config: { path: file } },
    ] as const
    for (const database of sources) await t.test(database.engine, async () => {
        const source = { id: randomUUID(), name: "isolated", ...database }
        const engine = database.engine
        const { tables } = await driver.describe(source)
        const access = { version: 3 as const, tables: tables.map(t => ({ name: t.name, columns: t.columns.map(c => readableField(c.name)) })) }
        const relations = [{ id: "sale-region", fromTable: "sales", toTable: "regions", mappings: [{ from: "region_id", to: "id" }] }]
        const compile = (sql: string, params?: Record<string, string | number>) =>
            compileDataset(sql, tables, engine, relations, engine === "postgresql" ? '"public".' : "", access, params)
        const totals = compile(`WITH totals AS (SELECT r.label AS area, SUM(s.amount) AS total FROM sales s
            INNER JOIN regions r ON s.region_id=r.id WHERE s.amount >= :threshold GROUP BY r.label)
            SELECT area, total, DENSE_RANK() OVER (ORDER BY total DESC) AS rank_no FROM totals ORDER BY total DESC`, { threshold: 10 })
        const counters = engine === "mysql" ? await mysqlStatementCounters(mysql.admin) : undefined
        for (let i = 0; i < 3; ++i) {
            const result = await driver.prepare(source, totals)
            assert.deepEqual(result.columns.map(c => c.name), ["area", "total", "rank_no"])
            assert.equal(result.parameterCount, totals.parameters.length)
            assert.ok(!("rows" in result))
        }
        if (counters) assert.deepEqual(await mysqlStatementCounters(mysql.admin), counters)
        // These fixed probes would fail at evaluation. Statement description must never evaluate them.
        if (engine === "postgresql") await driver.prepare(source, { sql: "SELECT 1 / $1 AS result", parameters: [0] })
        if (engine === "postgresql") {
            const monthlyRank = compile(`SELECT DATE_TRUNC('month', created_at) AS period, SUM(amount) AS revenue,
                DENSE_RANK() OVER (ORDER BY DATE_TRUNC('month', created_at)) AS sequence_no
                FROM sales GROUP BY DATE_TRUNC('month', created_at) ORDER BY period`)
            assert.deepEqual(monthlyRank.parameters, ["month"])
            await driver.prepare(source, monthlyRank)
            assert.deepEqual((await driver.execute(source, monthlyRank)).map(r => [Number(r.sequence_no), Number(r.revenue)]), [[1, 30], [2, 50]])
        }
        if (engine === "sqlite") await driver.prepare(source, { sql: "SELECT abs(-9223372036854775808) AS result", parameters: [] })
        const rows = await driver.execute(source, totals)
        assert.deepEqual(rows.map(r => [r.area, Number(r.total), Number(r.rank_no)]), [["West", 45, 1], ["East", 30, 2]])
        const arithmetic = compile("SELECT amount / 2 AS whole, amount / 2.0 AS fractional FROM sales WHERE id = 4")
        await driver.prepare(source, arithmetic)
        assert.deepEqual((await driver.execute(source, arithmetic)).map(r => [Number(r.whole), Number(r.fractional)]),
            [[engine === "mysql" ? 2.5 : 2, 2.5]])
        const precedence = compile(`SELECT amount * 2 AS product, id = 3 AND amount = 45 OR id = 4 AS n,
            id = 3 AND (amount = 45 OR id = 4) AS grouped FROM sales WHERE id >= 3 ORDER BY product DESC`)
        await driver.prepare(source, precedence)
        assert.deepEqual((await driver.execute(source, precedence)).map(r => [Number(r.product), Number(r.n), Number(r.grouped)]),
            [[90, 1, 1], [10, 1, 0]])
        const conditional = compile("SELECT SUM(CASE WHEN amount > :threshold THEN amount ELSE 0 END) AS revenue, " +
            "SUM(CASE WHEN amount > :threshold THEN 1 ELSE 0 END) AS n FROM sales", { threshold: 10 })
        await driver.prepare(source, conditional)
        assert.deepEqual((await driver.execute(source, conditional)).map(r => [Number(r.revenue), Number(r.n)]), [[65, 2]])
        const invalid = { sql: "SELECT absent_private_field FROM unknown_private_object", parameters: [] }
        await assert.rejects(driver.prepare(source, invalid), e => e instanceof ServiceError && e.reason === "sql_invalid" && !e.message.includes("private"))
        await assert.rejects(driver.prepare(source, totals, AbortSignal.abort()))
        const monthly = compile(`SELECT ${months[engine]} AS ym, SUM(amount) AS revenue FROM sales GROUP BY ym ORDER BY ym`)
        const result = await driver.prepare(source, monthly)
        assert.deepEqual(result.columns.map(c => c.name), ["ym", "revenue"])
        assert.deepEqual((await driver.execute(source, monthly)).map(r => [r.ym, Number(r.revenue)]), [["2025-03", 30], ["2025-04", 50]])
        const outer = compile(`SELECT r.id, COUNT(s.amount) AS n FROM regions r
            LEFT JOIN sales s ON r.id = s.region_id AND s.amount >= :threshold GROUP BY r.id ORDER BY r.id`, { threshold: 10 })
        await driver.prepare(source, outer)
        assert.deepEqual((await driver.execute(source, outer)).map(r => [Number(r.id), Number(r.n)]), [[1, 2], [2, 1], [3, 0]])
    })
})
