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
import { querySchema, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { createFixture } from "./fixture.js"

function report(datasourceId: string, relationId: string) {
    return querySchema.parse({
        id: "report", datasourceId, table: "sales", fields: ["area", "total", "day", "events"], limit: 1,
        lookup: { relationId, fields: [{ field: "region", as: "area" }] },
        filters: [{ field: "area", operator: "eq", value: "East" }],
        timeBucket: { unit: "day", field: "happened_at", as: "day" },
        groupBy: ["day", "area"],
        aggregates: [{ fn: "sum", field: "amount", as: "total" }, { fn: "count", field: "id", as: "events" }],
        having: [{ field: "total", operator: "gte", value: "30" }],
        orderBy: { field: "total", direction: "desc" },
    })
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
        const schema = await sources.describe(id)
        const metadata = buildAiMetadata(schema, schema.preferences, "sqlite", id)
        const relationId = metadata.relations[0]?.id
        assert.ok(relationId)
        const query = report(id, relationId)
        const result = await sources.execute(query, "rows", { pageInfo: true })
        assert.deepEqual(result, [
            { area: "East", total: 30, day: "2026-01-01", events: 2 },
            { area: "East", total: 30, day: "2026-01-02", events: 1 },
        ])
        assert.deepEqual(Object.keys(result[0]!), query.fields)
        assert.deepEqual(await sources.execute({ ...query, offset: 1 }), result.slice(1))
        assert.deepEqual(await sources.execute({ ...query, offset: 1 }, "count"), [{ count: 2 }])
        assert.deepEqual(await sources.execute({ ...query, having: [{ field: "events", operator: "gt", value: 9 }] }, "count"), [{ count: 0 }])

        const unique = querySchema.parse({
            id: "regions", datasourceId: id, table: "sales", lookup: query.lookup, fields: ["area"], distinct: true,
        })
        // Do not split a matched NULL and an unmatched lookup with a synthetic match column.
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
        const summary = querySchema.parse({
            id: "summary", datasourceId: id, table: "sales", fields: ["average", "lowest", "highest", "present"],
            lookup: { relationId: preferences.relations[0]!.id, fields: [{ field: "cost", as: "unit_cost" }] },
            aggregates: [
                { fn: "avg", field: "unit_cost", as: "average" }, { fn: "min", field: "amount", as: "lowest" },
                { fn: "max", field: "amount", as: "highest" }, { fn: "count", field: "unit_cost", as: "present" },
            ],
        })
        assert.deepEqual(await sources.execute(summary), [{ average: 4.6, lowest: 7, highest: 99, present: 5 }])
        const empty = querySchema.parse({ ...summary, filters: [{ field: "id", operator: "lt", value: 0 }] })
        assert.deepEqual(await sources.execute(empty), [{ average: null, lowest: null, highest: null, present: 0 }])
        assert.deepEqual(await sources.execute(empty, "count"), [{ count: 1 }])
        await sources.updateMetadata(id, { ...preferences, relations: [] })
        await assert.rejects(sources.execute(summary), { reason: "workspace_relation_unavailable" })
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
const query = report(datasourceId, relations[0]!.id!)

test("only the complete, visible, same-source key can authorize a lookup", () => {
    const metadata = buildAiMetadata({ tables, warnings: [] }, {
        ...emptyDatasourcePreferences(),
        aiScope: { mode: "selected", tables: [
            { name: "sales", columns: sales.columns.map(({ name }) => name) },
            { name: "units", columns: ["org", "id", "region"] },
        ] },
    }, "sqlite", datasourceId)
    assert.deepEqual(metadata.relations, relations)
    assert.doesNotMatch(JSON.stringify(metadata), /private_value/)
    const resolved = resolveQueryTable(query, metadata.tables, sqlite.engine, metadata.relations)
    assert.deepEqual(resolved.outputTable.columns.map(({ name }) => name), query.fields)
    assert.ok(!resolved.inputTable.columns.some(({ name }) => name === "total"))
    const hidden = { ...query, lookup: { ...query.lookup!, fields: [{ field: "private_value", as: "area" }] } }
    assert.throws(() => resolveQueryTable(hidden, metadata.tables, sqlite.engine, metadata.relations))
    const visible = buildAiMetadata({ tables, warnings: [] }, {
        ...emptyDatasourcePreferences(),
        aiScope: { mode: "selected", tables: [
            { name: "sales", columns: ["id", "unit_id", "amount"] }, { name: "units", columns: ["id", "region"] },
        ] },
    }, "sqlite", datasourceId)
    assert.deepEqual(visible.relations, [])
    const cross = { ...sales, relations: [{ ...sales.relations![0]!, sameDatasource: false }] }
    assert.deepEqual(getQueryRelations([cross, units], [], "sqlite", datasourceId), [])
    const other = getQueryRelations(tables, [], "sqlite", randomUUID())
    assert.throws(() => compileQuery(sqlite, query, tables, "rows", other))
    const partial = { ...relations[0]!, mappings: [{ from: "org", to: "org" }] }
    assert.throws(() => compileQuery(sqlite, query, tables, "rows", [partial]))
    assert.throws(() => compileQuery(sqlite, query, tables, "rows", [relations[0]!, partial]))
    assert.throws(() => resolveQueryTable(query, tables, "sqlite", relations, new Set(["total"])))
})

test("precise grouping uses the projected position, never a hidden same-name lookup column", t => {
    const db = new Database(":memory:")
    t.after(() => db.close())
    db.exec(`CREATE TABLE units(org INTEGER, id INTEGER, region TEXT, day TEXT, PRIMARY KEY(org,id));
        CREATE TABLE sales(id INTEGER PRIMARY KEY, org INTEGER, unit_id INTEGER, amount INTEGER, happened_at DATETIME);
        INSERT INTO units VALUES (1,1,'East','same');
        INSERT INTO sales VALUES (1,1,1,31,'2026-01-02 07:20:00'), (2,1,1,32,'2026-01-02 08:10:00');`)
    const schema = [sales, { ...units, columns: [...units.columns, { name: "day", type: "text" }] }]
    const chart = { unit: "hour", range: { type: "rolling", unit: "minute", count: 90 },
        anchor: new Date(2026, 0, 2, 10, 0).getTime(), compare: "previous" } as const
    const access = { tables: [{ name: "units", columns: [{ name: "day", read: false, filter: false, aggregate: false }] }] }
    const input = querySchema.parse({ ...query, limit: 10 })
    const plan = compileQuery(sqlite, input, schema, "rows", relations, { chart, access })
    assert.match(plan.sql, /GROUP BY 3, t\."region"/)
    assert.deepEqual(db.prepare(plan.sql).all(...plan.parameters), [
        { area: "East", total: 32, day: "2026-01-02 09:00:00", events: 1 },
        { area: "East", total: 31, day: "2026-01-02 08:00:00", events: 1 },
    ])
})

test("all dialects quote both join endpoints, bind WHERE and HAVING separately and page by the dimensions", () => {
    const config = { host: "localhost", database: "db", user: "reader", password: "", ssl: false }
    const postgres: Datasource = { ...sqlite, engine: "postgresql", config: { ...config, schema: 'a"b', port: 5432 } }
    const mysql: Datasource = { ...sqlite, engine: "mysql", config: { ...config, port: 3306 } }
    const literal = "East' OR TRUE --"
    const input = querySchema.parse({ ...query, filters: [{ field: "area", operator: "eq", value: literal }] })
    for (const source of [sqlite, postgres, mysql]) {
        const { sql, parameters } = compileQuery(source, input, tables, "rows", relations, { pageInfo: true })
        assert.deepEqual(parameters, [literal, "30"])
        assert.ok(!sql.includes(literal))
        assert.match(sql.replaceAll("`", '"'), /ORDER BY "total" DESC, "day", "area" LIMIT 2 OFFSET 0$/)
        if (source.engine === "postgresql") {
            assert.match(sql, /FROM "a""b"\."sales" AS s LEFT JOIN "a""b"\."units" AS t/)
            assert.match(sql, /WHERE t\."region" = \$1 GROUP BY CAST\(s\."happened_at" AS DATE\), t\."region" HAVING SUM\(s\."amount"\) >= \$2/)
        }
        const card = compileQuery(source, input, tables, "count", relations)
        assert.doesNotMatch(card.sql, /ORDER BY|OFFSET| LIMIT |lookup_matched/)
        assert.match(card.sql, /FROM \(SELECT .+ GROUP BY .+ HAVING .+\) AS result_rows/)
        assert.deepEqual(card.parameters, parameters)
        if (source.engine === "mysql") assert.match(card.sql, /^SELECT \/\*\+ MAX_EXECUTION_TIME\(5000\) \*\//)
    }
})

test("the compiler rejects invalid references, raw expressions, type errors and ambiguous derived results", () => {
    const invalid = [
        { sql: "select * from units" }, { distinct: true }, { groupBy: ["day", "day"] },
        { fields: ["day", "area", "total"] }, { fields: [...query.fields, "amount"] },
        { orderBy: { field: "id", direction: "asc" } },
        { filters: [{ field: "events", operator: "gt", value: 1 }] },
        { having: [{ field: "amount", operator: "gt", value: 2 }] },
        { having: [{ field: "total", operator: "contains", value: "3" }] },
        { having: [{ field: "events", operator: "gt", value: "two" }] },
        { timeBucket: { field: "area", unit: "day", as: "day" } },
        { timeBucket: { field: "amount", unit: "hour", as: "day" } },
        { aggregates: [{ fn: "sum", field: "area", as: "total" }, query.aggregates![1]] },
        { aggregates: [{ fn: "max", field: "events", as: "total" }, query.aggregates![1]] },
        { aggregates: [{ fn: "count", field: "*", as: "total" }, query.aggregates![1]] },
        { aggregates: [{ fn: "sum(amount) --", field: "amount", as: "total" }, query.aggregates![1]] },
        ...["id", "TOTAL", "day", "AREA", "__proto__", "constructor", "\0"].map((as) => ({
            fields: ["area", "total", "day", as], aggregates: [query.aggregates![0], { fn: "count", field: "id", as }],
        })),
    ]
    for (const change of invalid) {
        assert.throws(() => compileQuery(sqlite, { ...query, ...change } as WorkspaceQuery, tables, "rows", relations),
            { code: "invalid_input" }, JSON.stringify(change))
    }
    assert.throws(() => compileQuery(sqlite, query, tables, "rows", relations, { rowIdentity: { field: "id", value: 1 } }))
})
