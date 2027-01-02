import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import Database from "better-sqlite3"
import { checkDraft } from "../../server/ai/draft-validation.js"
import { redactFilters } from "../../server/ai/workspace-filter-values.js"
import { describeStatement } from "../../server/ai/tools/propose-sql.js"
import { bindNativeRead } from "../../server/datasources/query-binding.js"
import { canUseOutput } from "../../server/datasources/access-policy.js"
import type { Datasource, TableInfo } from "../../server/datasources/contracts.js"
import { compileQuery, resolveQueryTable } from "../../server/datasources/query.js"
import { nativeQuery, testAccess } from "../fixtures/native-query.js"
import { querySchema, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { statisticFields } from "../../shared/schemas/workspace-blocks/statistic-labels.js"
import { describeGrouping } from "../../src/components/workspace-blocks/shared/query-description.js"

const id = randomUUID()
const name = "entries"
const table: TableInfo = {
    name, columns: ["owner", "stage", "tag", "optional"].map(column => ({ name: column, type: "TEXT", nullable: true })),
}
const sqlite: Datasource = { id, name, engine: "sqlite", config: { path: ":memory:" } }
const count = { fn: "countRows", field: "*", as: "total" } as const
const query = nativeQuery(id, `SELECT stage, COUNT(*) AS total FROM entries WHERE tag = :tag
    GROUP BY stage HAVING COUNT(*) >= 2 ORDER BY total DESC`, name, ["stage", "total"], {
    annotations: { dimensions: ["stage"], measures: [count] }, parameters: { tag: "O'Brien" },
})
const access = testAccess([{ name, columns: [{ name: "stage" }, { name: "tag" }] }])

test("count reads all matching result rows and metric reads the first value, with or without the grouping key", () => {
    const source = { engine: "sqlite" as const, access, tables: [table], primaryKeyTables: [] }
    const sources = new Map([[id, source]])
    const card = { id: "total", type: "count", queryId: "q", title: "数量" }
    const bind = (sql: string) => bindNativeRead({ id: "q", datasourceId: id, sql, limit: 1 }, [table], "sqlite", [], access).query
    const candidate = (q: typeof query, components: object[] = [card]) => ({ version: 3, title: "统计", queries: [q], components })
    const db = new Database(":memory:")
    try {
        db.exec(`CREATE TABLE entries (stage TEXT, tag TEXT);
            INSERT INTO entries (stage) VALUES ('private_a'),('private_a'),('private_a'),('private_a'),('private_b'),('private_b'),('private_c')`)
        const execute = (q: typeof query, mode: "rows" | "count") => {
            const compiled = compileQuery(sqlite, q, [table], mode, [], { access })
            return db.prepare(compiled.sql).all(...compiled.parameters)
        }
        const rows = bind("SELECT stage FROM entries")
        assert.ok("document" in checkDraft(candidate(rows), redactFilters(undefined), sources, {}))
        assert.equal(execute(rows, "rows").length, 1)
        assert.deepEqual(execute(rows, "count"), [{ count: 7 }])
        const scalar = bind("SELECT COUNT(*) AS n FROM entries")
        for (const columns of ["", "stage, "]) {
            const sql = `SELECT ${columns}COUNT(*) AS n FROM entries GROUP BY stage ORDER BY n DESC`
            const grouped = bind(sql)
            const metric = { ...card, id: "first", type: "metric", field: "n" }
            const valid = checkDraft(candidate(grouped, [card, metric]), redactFilters(undefined), sources, {})
            assert.ok("document" in valid, JSON.stringify(valid))
            assert.deepEqual(execute(grouped, "count"), [{ count: 3 }])
            assert.deepEqual(execute(grouped, "rows"), [{ ...(columns && { stage: "private_a" }), n: 4 }])
            // Replacing the SQL under the same ID must invalidate the old group count.
            const replaced = checkDraft(candidate(scalar), redactFilters(valid.document), sources, {}, card.id)
            assert.ok("issues" in replaced)
            assert.equal(replaced.issues[0]?.diagnostic?.constraint?.binding?.kind, "count_aggregate")
        }
        const missing = checkDraft(candidate({ ...scalar, annotations: undefined }), redactFilters(undefined), sources, {})
        assert.ok("issues" in missing)
        assert.equal(missing.issues[0]?.diagnostic?.constraint?.binding?.kind, "count_aggregate")
        assert.deepEqual(execute(scalar, "rows"), [{ n: 7 }])
    } finally { db.close() }
})

test("a revoked grouping column is not exposed by a SQL or count binding diagnostic", () => {
    const sources = new Map([[id, { engine: "sqlite" as const, access, tables: [table], primaryKeyTables: [] }]])
    const sql = "SELECT COUNT(*) AS n FROM entries WHERE tag = :tag GROUP BY owner"
    const hidden = bindNativeRead({ id: "q", datasourceId: id, sql, parameters: { tag: "private_tag" } },
        [table], "sqlite", [], testAccess([table])).query
    const feedback = describeStatement(sources, id, sql, hidden.parameters)
    assert.equal(feedback.ok, false)
    const denied = checkDraft({ version: 3, title: "统计", queries: [hidden],
        components: [{ id: "total", type: "count", queryId: "q", title: "数量" }] }, redactFilters(undefined), sources, {})
    assert.ok("issues" in denied)
    assert.doesNotMatch(JSON.stringify([feedback, denied]), /owner|private_tag|count_aggregate|resultGrain/)
})

test("COUNT(*) applies filters, grouping and bound HAVING to nullable data", () => {
    const db = new Database(":memory:")
    try {
        db.exec(`CREATE TABLE entries (owner TEXT, stage TEXT, tag TEXT, optional TEXT);
            INSERT INTO entries VALUES
              ('approved',NULL,'O''Brien',NULL), ('approved',NULL,'O''Brien','x'),
              ('another',NULL,'O''Brien','y'), ('approved',NULL,'other','z'),
              ('approved','one','O''Brien','x'), ('another','one','O''Brien','y')`)
        const compiled = compileQuery(sqlite, query, [table], "rows", [], { access })
        assert.deepEqual(db.prepare(compiled.sql).all(...compiled.parameters), [{ stage: null, total: 3 }, { stage: "one", total: 2 }])
        const both = nativeQuery(id, query.sql!.replace(" AS total", " AS total, COUNT(optional) AS values_seen"),
            name, [...query.fields, "values_seen"], { parameters: query.parameters })
        assert.throws(() => compileQuery(sqlite, both, [table], "rows", [], { access }), { code: "forbidden" })
        const allowed = compileQuery(sqlite, both, [table], "rows", [], { access: testAccess([table]) })
        assert.deepEqual(db.prepare(allowed.sql).all(...allowed.parameters), [
            { stage: null, total: 3, values_seen: 2 }, { stage: "one", total: 2, values_seen: 2 },
        ])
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
        assert.equal(result.outputTable.columns[1]?.type, "integer")
        assert.ok(canUseOutput(access, query, "total", result))
        const { sql, parameters } = compileQuery(source, query, [table], "rows", [], { access })
        const normalized = sql.replaceAll("`", '"')
        assert.match(normalized, /"stage", COUNT\(\*\) AS "total" FROM /)
        assert.match(normalized, /ORDER BY "total" DESC/)
        assert.ok(normalized.includes(" HAVING (COUNT(*) >= "))
        assert.doesNotMatch(sql, /approved|Brien/)
        assert.deepEqual(parameters, ["O'Brien", 2])
        for (const denied of [testAccess([]), ...["stage", "tag"].map(field => testAccess([{ name, columns: [{ name: field }] }]))]) {
            assert.throws(() => compileQuery(source, query, [table], "rows", [], { access: denied }), { code: "forbidden" })
            assert.equal(canUseOutput(denied, query, "total", result), false)
        }
    }
})

test("a time chart can accumulate row counts without exposing a fictitious source field", () => {
    const timed = nativeQuery(id, "SELECT DATE(seen) AS day, COUNT(*) AS total FROM entries GROUP BY DATE(seen)", name, ["day", "total"], {
        id: "time", timeAxis: { field: "seen", unit: "day", as: "day" }, annotations: { dimensions: ["day"], measures: [count] },
    })
    const chart = {
        type: "chart", id: "trend", title: "记录数", queryId: timed.id, xField: "day", yField: "total", chartType: "line",
        analysis: { cumulative: true, share: true },
    } as const
    const doc = { version: 3, title: "趋势", queries: [timed], components: [chart] }
    assert.ok(workspaceDocumentSchema.safeParse(doc).success)
    assert.equal(timed.annotations?.measures?.find(m => m.as === "total")?.fn, "countRows")
    assert.equal(statisticFields(chart, timed).has("*"), false)
    assert.match(describeGrouping(timed), /统计行数 → total/)
    assert.doesNotMatch(describeGrouping(timed), /\*/)
    const incompatible = { ...chart, valueFormat: { format: "date" } }
    assert.equal(workspaceDocumentSchema.safeParse({ ...doc, components: [incompatible] }).success, false)
})

test("row counts on an explicit join honor the ON predicate and group unmatched rows under NULL", () => {
    const target: TableInfo = {
        name: "stages", columns: [
            { name: "code", type: "TEXT", primaryKeyPosition: 1 },
            { name: "label", type: "TEXT" }, { name: "region", type: "TEXT" },
        ],
    }
    const relation = { id: randomUUID(), fromTable: name, toTable: target.name, mappings: [{ from: "stage", to: "code" }] }
    const grouped = nativeQuery(id, `SELECT s.label, COUNT(*) AS total FROM entries e
        LEFT JOIN stages s ON e.stage = s.code AND s.region = 'local' WHERE e.tag = :tag
        GROUP BY s.label ORDER BY s.label`, name, ["label", "total"], { parameters: query.parameters })
    const compile = (visible: boolean) => compileQuery(sqlite, grouped, [table, target], "rows", [relation], {
        access: testAccess([table, { ...target, columns: target.columns.filter(c => visible || c.name !== "label") }]),
    })
    assert.throws(() => compile(false), { code: "forbidden" })
    const { sql, parameters } = compile(true)
    assert.deepEqual(parameters, ["local", "O'Brien"])
    const db = new Database(":memory:")
    try {
        db.exec(`CREATE TABLE entries (owner TEXT, stage TEXT, tag TEXT, optional TEXT);
            CREATE TABLE stages (code TEXT PRIMARY KEY, label TEXT, region TEXT);
            INSERT INTO entries VALUES
              ('approved','a','O''Brien',NULL), ('approved','b','O''Brien',NULL),
              ('approved',NULL,'O''Brien',NULL), ('another','a','O''Brien',NULL);
            INSERT INTO stages VALUES ('a','ready','local'), ('b','hidden','external')`)
        assert.deepEqual(db.prepare(sql).all(...parameters), [{ label: null, total: 2 }, { label: "ready", total: 2 }])
    } finally { db.close() }
})

test("countRows rejects stray operands, aliases and unbound projections", () => {
    for (const field of [undefined, "tag", "stage", " * "]) {
        assert.equal(querySchema.safeParse({ ...query, annotations: { measures: [{ ...count, field }] } }).success, false)
    }
    const conflict = querySchema.parse({ ...query, fields: ["stage", "tag"], annotations: { dimensions: ["stage"], measures: [{ ...count, as: "tag" }] } })
    assert.throws(() => compileQuery(sqlite, conflict, [table]), { reason: "workspace_invalid_params" })
    assert.throws(() => compileQuery(sqlite, { ...query, annotations: { measures: [{ ...count, fn: "count" }] } }, [table]),
        { reason: "workspace_invalid_params" })
    const raw = nativeQuery(id, "SELECT * FROM entries", name, ["*"])
    assert.throws(() => compileQuery(sqlite, raw, [table]), { code: "invalid_input" })
})
