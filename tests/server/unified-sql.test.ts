import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import test from "node:test"
import Database from "better-sqlite3"
import { createApplication } from "../../server/application.js"
import { buildAiMetadata } from "../../server/datasources/ai-metadata.js"
import type { Datasource, TableInfo } from "../../server/datasources/contracts.js"
import { compileQuery, getQueryRelations, resolveQueryTable } from "../../server/datasources/query.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { nativeQuery, testAccess } from "../fixtures/native-query.js"
import { createFixture } from "./fixture.js"

function report(datasourceId: string, composite = false) {
    const key = composite ? "s.org = u.org AND s.unit_id = u.id" : "s.unit_id = u.id"
    return nativeQuery(datasourceId, `SELECT u.region AS area, SUM(s.amount) AS total, DATE(s.happened_at) AS day, COUNT(s.id) AS events
        FROM sales s LEFT JOIN units u ON ${key} WHERE u.region = :area
        GROUP BY DATE(s.happened_at), u.region HAVING SUM(s.amount) >= 30 ORDER BY total DESC, day ASC, area ASC`,
        "sales", ["area", "total", "day", "events"], { limit: 1, parameters: { area: "East" } })
}

test("live SQLite uses the scoped foreign key, filters before and after grouping, and counts the unpaged result", async (t) => {
    const { directory, storage } = await createFixture(t)
    const path = join(directory, "sales.sqlite")
    const db = new Database(path)
    try {
        db.exec(`
            CREATE TABLE units (id INTEGER PRIMARY KEY, region TEXT, cost INTEGER);
            CREATE TABLE sales (
                id INTEGER PRIMARY KEY, unit_id INTEGER REFERENCES units(id), amount INTEGER, happened_at DATETIME
            );
            INSERT INTO units VALUES (1, 'East', 5), (2, 'West', 3), (3, NULL, NULL);
            INSERT INTO sales VALUES
              (1, 1, 10, '2026-01-01 08:00:00'), (2, 1, 20, '2026-01-01 19:00:00'),
              (3, 2, 80, '2026-01-01 20:00:00'), (4, 1, 30, '2026-01-02 08:00:00'),
              (5, NULL, 99, '2026-01-03 10:00:00'), (6, 1, 7, '2026-01-03 08:00:00'),
              (7, 3, NULL, '2026-01-04 10:00:00');
        `)
    } finally {
        db.close()
    }
    const { sources } = createApplication(storage)
    try {
        const { id } = await sources.create({ name: "sales", engine: "sqlite", config: { path } })
        const initial = await sources.describe(id)
        await sources.updateMetadata(id, { ...initial.preferences, access: testAccess(initial.tables) })
        const schema = await sources.describe(id)
        const metadata = buildAiMetadata(schema, schema.preferences, "sqlite", id)
        const relationId = metadata.relations[0]?.id
        assert.ok(relationId)
        const query = report(id)
        await sources.prepareRead(query)
        const result = await sources.execute(query, "rows", { pageInfo: true })
        assert.deepEqual(result, [
            { area: "East", total: 30, day: "2026-01-01", events: 2 },
            { area: "East", total: 30, day: "2026-01-02", events: 1 },
        ])
        assert.deepEqual(Object.keys(result[0]!), query.fields)
        assert.deepEqual(await sources.execute({ ...query, offset: 1 }), result.slice(1))
        assert.deepEqual(await sources.execute({ ...query, offset: 1 }, "count"), [{ count: 2 }])
        assert.deepEqual(await sources.execute({ ...query, sql: query.sql!.replace("SUM(s.amount) >= 30", "COUNT(s.id) > 9") }, "count"), [{ count: 0 }])

        const unique = nativeQuery(id,
            "SELECT DISTINCT u.region AS area FROM sales s LEFT JOIN units u ON s.unit_id = u.id ORDER BY area",
            "sales", ["area"])
        assert.deepEqual(await sources.execute(unique), [{ area: null }, { area: "East" }, { area: "West" }])
        assert.deepEqual(await sources.execute(unique, "count"), [{ count: 3 }])

        const preferences = await sources.updateMetadata(id, {
            ...schema.preferences,
            relations: [{
                id: randomUUID(), fromTable: "sales", toTable: "units", description: "销售单位",
                mappings: [{ from: "unit_id", to: "id" }],
            }],
        })
        await assert.rejects(sources.execute(query, "rows", { prepared: { id, schema } }), { reason: "workspace_source_changed" })
        const summary = nativeQuery(id, `SELECT AVG(u.cost) AS average, MIN(s.amount) AS lowest, MAX(s.amount) AS highest, COUNT(u.cost) AS present
            FROM sales s LEFT JOIN units u ON s.unit_id = u.id`, "sales", ["average", "lowest", "highest", "present"])
        assert.deepEqual(await sources.execute(summary), [{ average: 4.6, lowest: 7, highest: 99, present: 5 }])
        const empty = { ...summary, sql: summary.sql + " WHERE s.id < 0" }
        assert.deepEqual(await sources.execute(empty), [{ average: null, lowest: null, highest: null, present: 0 }])
        assert.deepEqual(await sources.execute(empty, "count"), [{ count: 1 }])
        await sources.updateMetadata(id, { ...preferences, relations: [] })
        // The database key is still valid after removal of a duplicate user relation.
        assert.deepEqual(await sources.execute(summary), [{ average: 4.6, lowest: 7, highest: 99, present: 5 }])
        const latest = await sources.describe(id)
        await sources.updateMetadata(id, { ...latest.preferences, access: testAccess([latest.tables.find(t => t.name === "sales")!]) })
        await assert.rejects(sources.execute(summary), { code: "forbidden" })
    } finally {
        await sources.close()
    }
})

const datasourceId = randomUUID()
const sales: TableInfo = {
    name: "sales",
    columns: [
        { name: "id", type: "integer", primaryKeyPosition: 1 }, { name: "org", type: "integer" },
        { name: "unit_id", type: "integer" }, { name: "amount", type: "decimal" }, { name: "happened_at", type: "timestamp" },
    ],
    relations: [{
        name: "units_fk", source: "database", fromTable: "sales", toTable: "units", toSchema: null, sameDatasource: true,
        mappings: [{ from: "org", to: "org" }, { from: "unit_id", to: "id" }],
    }],
}
const units: TableInfo = {
    name: "units",
    columns: [
        { name: "org", type: "integer", primaryKeyPosition: 1 }, { name: "id", type: "integer", primaryKeyPosition: 2 },
        { name: "region", type: "varchar" }, { name: "private_value", type: "integer" },
    ],
}
const tables = [sales, units]
const sqlite: Datasource = { id: datasourceId, engine: "sqlite", name: "local", config: { path: ":memory:" } }
const relations = getQueryRelations(tables, [], sqlite.engine, datasourceId)
const query = report(datasourceId, true)

test("only the complete, visible, same-source key can authorize a lookup", () => {
    const metadata = buildAiMetadata({ tables, warnings: [] }, {
        ...emptyDatasourcePreferences(),
        access: testAccess([sales, { ...units, columns: units.columns.filter(c => c.name !== "private_value") }]),
    }, "sqlite", datasourceId)
    assert.deepEqual(metadata.relations, relations)
    assert.doesNotMatch(JSON.stringify(metadata), /private_value/)
    const resolved = resolveQueryTable(query, metadata.tables, sqlite.engine, metadata.relations)
    assert.deepEqual(resolved.outputTable.columns.map(({ name }) => name), query.fields)
    assert.ok(!resolved.inputTable.columns.some(({ name }) => name === "private_value"))
    const hidden = { ...query, sql: query.sql!.replaceAll("u.region", "u.private_value") }
    assert.throws(() => resolveQueryTable(hidden, metadata.tables, sqlite.engine, metadata.relations))
    const visible = buildAiMetadata({ tables, warnings: [] }, {
        ...emptyDatasourcePreferences(),
        access: testAccess([sales, { ...units, columns: units.columns.filter(c => c.name === "id" || c.name === "region") }]),
    }, "sqlite", datasourceId)
    assert.deepEqual(visible.relations, [])
    const cross = { ...sales, relations: [{ ...sales.relations![0]!, sameDatasource: false }] }
    assert.deepEqual(getQueryRelations([cross, units], [], "sqlite", datasourceId), [])
    assert.throws(() => compileQuery({ ...sqlite, id: randomUUID() }, query, tables, "rows", relations))
    const partial = { ...relations[0]!, mappings: [{ from: "org", to: "org" }] }
    assert.throws(() => compileQuery(sqlite, query, tables, "rows", [partial]))
    assert.throws(() => compileQuery(sqlite, report(datasourceId), tables, "rows", relations))
})

test("precise grouping uses the projected position, never a hidden same-name lookup column", t => {
    const db = new Database(":memory:")
    t.after(() => db.close())
    db.exec(`CREATE TABLE units(org INTEGER, id INTEGER, region TEXT, day TEXT, PRIMARY KEY(org,id));
        CREATE TABLE sales(id INTEGER PRIMARY KEY, org INTEGER, unit_id INTEGER, amount INTEGER, happened_at DATETIME);
        INSERT INTO units VALUES (1,1,'East','same');
        INSERT INTO sales VALUES (1,1,1,31,'2026-01-02 07:20:00'), (2,1,1,32,'2026-01-02 08:10:00');`)
    const schema = [sales, { ...units, columns: [...units.columns, { name: "day", type: "text" }] }]
    const input = { ...query, limit: 10, sql: query.sql!.replaceAll("DATE(s.happened_at)", "STRFTIME('%Y-%m-%d %H:00:00', s.happened_at)") }
    const plan = compileQuery(sqlite, input, schema, "rows", relations, { access: testAccess(tables) })
    assert.match(plan.sql, /GROUP BY 3, 1/)
    assert.deepEqual(db.prepare(plan.sql).all(...plan.parameters), [
        { area: "East", total: 32, day: "2026-01-02 08:00:00", events: 1 },
        { area: "East", total: 31, day: "2026-01-02 07:00:00", events: 1 },
    ])
})

test("all dialects quote both join endpoints, bind WHERE and HAVING separately and page by the dimensions", () => {
    const config = { host: "localhost", database: "db", user: "reader", password: "", ssl: false }
    const postgres: Datasource = { ...sqlite, engine: "postgresql", config: { ...config, schema: 'a"b', port: 5432 } }
    const mysql: Datasource = { ...sqlite, engine: "mysql", config: { ...config, port: 3306 } }
    const literal = "East' OR TRUE --"
    const input = { ...query, parameters: { area: literal } }
    for (const source of [sqlite, postgres, mysql]) {
        const { sql, parameters } = compileQuery(source, input, tables, "rows", relations, { pageInfo: true })
        assert.deepEqual(parameters, [literal, 30])
        assert.ok(!sql.includes(literal))
        assert.match(sql.replaceAll("`", '"'), /ORDER BY "total" DESC, "day" ASC, "area" ASC.*LIMIT 2 OFFSET 0$/)
        if (source.engine === "postgresql") {
            assert.match(sql, /FROM ONLY "a""b"\."sales" AS "s" LEFT JOIN ONLY "a""b"\."units" AS "u"/)
            assert.match(sql, /WHERE \("u"\."region" = \$1\) GROUP BY 3, 1 HAVING \(SUM\("s"\."amount"\) >= .*\$2/)
        }
        const card = compileQuery(source, input, tables, "count", relations)
        assert.doesNotMatch(card.sql, /OFFSET| LIMIT /)
        assert.match(card.sql, /FROM \(SELECT .+ GROUP BY .+ HAVING .+\) AS result_set/)
        assert.deepEqual(card.parameters, parameters)
        if (source.engine === "mysql") assert.match(card.sql, /^SELECT \/\*\+ MAX_EXECUTION_TIME\(5000\) \*\//)
    }
})

test("the compiler rejects invalid references, raw expressions, type errors and ambiguous derived results", () => {
    for (const change of [
        { sql: "SELECT * FROM units" }, { fields: ["day", "area", "total"] }, { fields: [...query.fields, "amount"] },
        { orderBy: { field: "id", direction: "asc" as const } }, { parameters: {} },
        { sql: query.sql!.replace("SUM(s.amount)", "SUM(u.region)") },
        { sql: query.sql!.replace("COUNT(s.id)", "COUNT(events)") },
        { sql: query.sql!.replace("s.unit_id = u.id", "s.unit_id = u.other") },
        { sql: query.sql!.replace("AS events", "AS total") },
        { sql: query.sql! + "; DELETE FROM sales" },
    ]) assert.throws(() => compileQuery(sqlite, { ...query, ...change }, tables, "rows", relations), { code: "invalid_input" })
})
