import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import Database from "better-sqlite3"
import { canUseOutput, tableCapabilities } from "../../server/datasources/access-policy.js"
import type { Datasource, TableInfo } from "../../server/datasources/contracts.js"
import { compileQuery, resolveQueryTable } from "../../server/datasources/query.js"
import { visitQueryFields } from "../../server/workspaces/field-bindings.js"
import { querySchema, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { statisticFields } from "../../shared/schemas/workspace-blocks/statistic-labels.js"
import { fieldMeaning } from "../../shared/schemas/workspace-blocks/value-format.js"
import { describeGrouping } from "../../src/components/workspace-blocks/shared/query-description.js"

const id = randomUUID()
const name = "entries"
const table: TableInfo = {
    name, columns: ["owner", "stage", "tag", "*"].map(column => ({ name: column, type: "TEXT", nullable: true })),
}
const sqlite: Datasource = { id, name, engine: "sqlite", config: { path: ":memory:" } }
const count = { fn: "countRows", field: "*", as: "total" } as const
const query = querySchema.parse({
    id: "q", datasourceId: id, table: name, fields: ["stage", "total"], groupBy: ["stage"], aggregates: [count],
    filters: [{ field: "tag", operator: "eq", value: "O'Brien" }], having: [{ field: "total", operator: "gte", value: 2 }],
    orderBy: { field: "total", direction: "desc" },
})
const scope = { field: "owner", value: "approved" }
const access = { tables: [{ name, row: scope, columns: [
    { name: "owner", read: false }, { name: "*", read: false, aggregate: false, sort: false, filter: false, defaultVisible: false },
] }] }

test("COUNT(*) applies the row scope, filters, grouping and bound HAVING to nullable data", () => {
    const db = new Database(":memory:")
    try {
        db.exec(`CREATE TABLE entries (owner TEXT, stage TEXT, tag TEXT, "*" TEXT);
            INSERT INTO entries VALUES
              ('approved',NULL,'O''Brien',NULL), ('approved',NULL,'O''Brien','x'),
              ('another',NULL,'O''Brien','y'), ('approved',NULL,'other','z'),
              ('approved','one','O''Brien','x'), ('another','one','O''Brien','y')`)
        const compiled = compileQuery(sqlite, query, [table], "rows", [], { access })
        assert.deepEqual(db.prepare(compiled.sql).all(...compiled.parameters), [{ stage: null, total: 2 }])

        const both = querySchema.parse({ ...query, fields: [...query.fields, "values_seen"],
            aggregates: [count, { fn: "count", field: "*", as: "values_seen" }] })
        assert.throws(() => compileQuery(sqlite, both, [table], "rows", [], { access }), { code: "forbidden" })
        const allowed = compileQuery(sqlite, both, [table], "rows", [], { access: { tables: [{ name, row: scope }] } })
        assert.match(allowed.sql, /COUNT\("\*"\) AS "values_seen"/)
        assert.deepEqual(db.prepare(allowed.sql).all(...allowed.parameters), [{ stage: null, total: 2, values_seen: 1 }])
        visitQueryFields(both, field => field === "*" ? "renamed" : field)
        assert.deepEqual(both.aggregates?.map(item => item.field), ["*", "renamed"])
    } finally { db.close() }
})

test("row counts bind no physical column and retain the same permissions and parameters in every dialect", () => {
    const connection = { host: "localhost", database: "db", user: "reader", password: "", ssl: false }
    const sources: Datasource[] = [
        sqlite, { id, name, engine: "file", config: {} },
        { id, name, engine: "postgresql", config: { ...connection, port: 5432, schema: "sample" } },
        { id, name, engine: "mysql", config: { ...connection, port: 3306 } },
    ]
    for (const source of sources) {
        const result = resolveQueryTable(query, [table], source.engine)
        assert.deepEqual(result.outputTable.columns[1], { name: "total", type: "integer", nullable: false })
        assert.deepEqual(tableCapabilities(access, query, result), {})
        const { sql, parameters } = compileQuery(source, query, [table], "rows", [], { access })
        const normalized = sql.replaceAll("`", '"')
        assert.match(normalized, /"stage", COUNT\(\*\) AS "total" FROM /)
        assert.match(normalized, /ORDER BY "total" DESC/)
        assert.ok(normalized.includes(" HAVING COUNT(*) >= " + (source.engine === "postgresql" ? "$3" : "?")))
        assert.doesNotMatch(sql, /approved|Brien/)
        assert.deepEqual(parameters, ["O'Brien", "approved", 2])
        for (const rule of [
            { read: false }, { columns: [{ name: "tag", filter: false }] }, { columns: [{ name: "stage", aggregate: false }] },
        ]) {
            const denied = { tables: [{ name, ...rule }] }
            assert.throws(() => compileQuery(source, query, [table], "rows", [], { access: denied }), { code: "forbidden" })
        }
    }
    assert.equal(canUseOutput({ tables: [{ name, export: false }] }, query, "total", "export"), false)
})

test("a time chart can accumulate row counts without exposing a fictitious source field", () => {
    const timed = querySchema.parse({
        id: "time", datasourceId: id, table: name, fields: ["day", "total"], timeBucket: { field: "seen", unit: "day", as: "day" },
        groupBy: ["day"], aggregates: [count],
    })
    const chart = {
        type: "chart", id: "trend", title: "记录数", queryId: timed.id, xField: "day", yField: "total", chartType: "line",
        analysis: { cumulative: true, share: true },
    } as const
    const doc = { version: 2, title: "趋势", queries: [timed], components: [chart] }
    assert.ok(workspaceDocumentSchema.safeParse(doc).success)
    assert.deepEqual(fieldMeaning(timed, "total"), { field: "total", operation: "countRows" })
    assert.equal(statisticFields(chart, timed).has("*"), false)
    assert.match(describeGrouping(timed), /统计行数 → total/)
    assert.doesNotMatch(describeGrouping(timed), /\*/)
    const incompatible = { ...chart, valueFormat: { format: "date" } }
    assert.equal(workspaceDocumentSchema.safeParse({ ...doc, components: [incompatible] }).success, false)
})

test("row counts on a confirmed lookup honor both scopes and group unmatched rows under NULL", () => {
    const target: TableInfo = {
        name: "stages", columns: [
            { name: "code", type: "TEXT", primaryKeyPosition: 1 },
            { name: "label", type: "TEXT" }, { name: "region", type: "TEXT" },
        ],
    }
    const relation = { id: randomUUID(), fromTable: name, toTable: target.name, mappings: [{ from: "stage", to: "code" }] }
    const grouped = querySchema.parse({
        ...query, fields: ["label", "total"], groupBy: ["label"], having: [],
        lookup: { relationId: relation.id, fields: [{ field: "label", as: "label" }] },
    })
    const rule = { name: target.name, row: { field: "region", value: "local" } }
    const compile = (aggregate: boolean) => compileQuery(sqlite, grouped, [table, target], "rows", [relation], {
        access: { tables: [...access.tables, { ...rule, columns: [{ name: "label", aggregate }] }] },
    })
    assert.throws(() => compile(false), { code: "forbidden" })
    const { sql, parameters } = compile(true)
    assert.deepEqual(parameters, ["local", "O'Brien", "approved"])
    const db = new Database(":memory:")
    try {
        db.exec(`CREATE TABLE entries (owner TEXT, stage TEXT, tag TEXT, "*" TEXT);
            CREATE TABLE stages (code TEXT PRIMARY KEY, label TEXT, region TEXT);
            INSERT INTO entries VALUES
              ('approved','a','O''Brien',NULL), ('approved','b','O''Brien',NULL),
              ('approved',NULL,'O''Brien',NULL), ('another','a','O''Brien',NULL);
            INSERT INTO stages VALUES ('a','ready','local'), ('b','hidden','external')`)
        assert.deepEqual(db.prepare(sql).all(...parameters), [{ label: null, total: 2 }, { label: "ready", total: 1 }])
    } finally { db.close() }
})

test("countRows rejects stray operands, aliases and unbound projections", () => {
    for (const field of [undefined, "tag", "stage", " * "]) {
        assert.equal(querySchema.safeParse({ ...query, aggregates: [{ ...count, field }] }).success, false)
    }
    const conflict = querySchema.parse({ ...query, fields: ["stage", "tag"], aggregates: [{ ...count, as: "tag" }] })
    assert.throws(() => compileQuery(sqlite, conflict, [table]), { reason: "workspace_invalid_params" })
    const normal = { ...table, columns: table.columns.filter(column => column.name !== "*") }
    assert.throws(() => compileQuery(sqlite, { ...query, aggregates: [{ ...count, fn: "count" }] }, [normal]),
        { reason: "workspace_field_unavailable" })
    const raw = querySchema.parse({ id: "list", datasourceId: id, table: name, fields: ["*"] })
    assert.throws(() => compileQuery(sqlite, raw, [normal]), { reason: "workspace_field_unavailable" })
})
