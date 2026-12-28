import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import Database from "better-sqlite3"
import { queryBindingChange } from "../../shared/workspace-binding-changes.js"
import { redactFilters, restoreFilters } from "../../server/ai/workspace-filter-values.js"
import type { Datasource, TableInfo } from "../../server/datasources/contracts.js"
import { compileQuery, getQueryRelations, resolveQueryTable } from "../../server/datasources/query.js"
import { compileDataset } from "../../server/datasources/sql/select.js"
import { querySchema, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { workspaceResponseSchema } from "../../shared/schemas/workspace-response.js"
import { VERSION_READ_HEADER } from "../../shared/schemas/workspace-versions.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

const source: Datasource = { id: randomUUID(), name: "test", engine: "sqlite", config: { path: ":memory:" } }
const tables: TableInfo[] = [
    { name: "sales", columns: [
        { name: "id", type: "integer", primaryKeyPosition: 1 },
        { name: "region_id", type: "integer" }, { name: "amount", type: "integer" },
    ], relations: [{
        name: "region_fk", source: "database", fromTable: "sales", toTable: "regions", toSchema: null, sameDatasource: true,
        mappings: [{ from: "region_id", to: "id" }],
    }] },
    { name: "regions", columns: [
        { name: "id", type: "integer", primaryKeyPosition: 1 }, { name: "label", type: "text" },
    ] },
]
const relations = getQueryRelations(tables, [], source.engine, source.id)
const sql = `WITH totals AS (
    SELECT r.label AS area, SUM(s.amount) AS total FROM sales s
    INNER JOIN regions r ON s.region_id = r.id
    WHERE s.amount >= 10 GROUP BY r.label
) SELECT area, total, DENSE_RANK() OVER (ORDER BY total DESC) AS position_no
FROM totals ORDER BY total DESC`
const query = querySchema.parse({
    id: "q",
    datasourceId: source.id,
    table: "sales",
    fields: ["area", "total", "position_no"],
    sql,
    limit: 1,
    operation: { id: "data.query", version: 2 } as const,
})

function openData() {
    const db = new Database(":memory:")
    db.exec(`
        CREATE TABLE regions (id INTEGER PRIMARY KEY, label TEXT);
        CREATE TABLE sales (id INTEGER PRIMARY KEY, region_id INTEGER REFERENCES regions(id), amount INTEGER, private_field TEXT);
        INSERT INTO regions VALUES (1,'East'), (2,'West'), (3,'North');
        INSERT INTO sales VALUES (1,1,20,NULL),(2,1,10,NULL),(3,2,45,NULL),(4,2,5,NULL),(5,3,15,NULL);
        PRAGMA query_only = ON;
    `)
    return db
}

test("SQL output supports outer sorting, filtering, pagination, total and preserved window ranks on SQLite", (t) => {
    const db = openData()
    t.after(() => db.close())
    const { dataset } = resolveQueryTable(query, tables, source.engine, relations)
    assert.ok(dataset)
    assert.deepEqual(dataset.relations, new Set([relations[0]!.id]))
    assert.deepEqual(dataset.dependencies.get("sales"), new Set(["amount", "region_id"]))
    assert.deepEqual(dataset.dependencies.get("regions"), new Set(["id", "label"]))
    const east = { area: "East", total: 30, position_no: 2 }
    const west = { area: "West", total: 45, position_no: 1 }
    const run = (...args: Parameters<typeof compileQuery>) => {
        const plan = compileQuery(...args)
        return db.prepare(plan.sql).all(...plan.parameters)
    }
    assert.deepEqual(run(source, query, tables, "rows", relations, { pageInfo: true }), [west, east])
    assert.deepEqual(run(source, { ...query, offset: 1 }, tables, "rows", relations), [east])
    const options = { table: {
        sorts: [{ field: "area", direction: "asc" as const }], search: { fields: ["area"], value: "st" },
    } }
    assert.deepEqual(run(source, query, tables, "rows", relations, options), [east])
    assert.deepEqual(run(source, query, tables, "tableTotal", relations, options), [{ count: 2 }])
    const filtered = querySchema.parse({ ...query, filters: [{ field: "total", operator: "gte", value: "30" }] })
    assert.deepEqual(run(source, filtered, tables, "count", relations), [{ count: 2 }])
    assert.deepEqual(run(source, query, tables, "rows", relations, { table: {
        where: { join: "and", groups: [{ join: "and", rules: [{ field: "total", operator: "eq", values: ["30"] }] }] },
    } }), [east])
})

test("CTE expansion binds every occurrence in SQL order and preserves quoted values", (t) => {
    const db = openData()
    t.after(() => db.close())
    const text = `WITH selected AS (SELECT id FROM sales WHERE amount > 40)
        SELECT id, 'it''s; fine' AS tag FROM selected UNION ALL SELECT id, 'next' AS tag FROM selected`
    const result = compileDataset(text, tables, "sqlite")
    assert.deepEqual(result.parameters, ["it's; fine", 40, "next", 40])
    assert.doesNotMatch(result.sql, /fine|next|40/)
    assert.deepEqual(db.prepare(result.sql).all(...result.parameters), [{ id: 3, tag: "it's; fine" }, { id: 3, tag: "next" }])
    const postgres = compileDataset(text, tables, "postgresql")
    assert.deepEqual(postgres.sql.match(/\$\d+/g), ["$1", "$2", "$3", "$2"])
    assert.deepEqual(postgres.parameters, ["it's; fine", 40, "next"])
    assert.deepEqual(compileDataset(text, tables, "mysql").parameters, result.parameters)
})

test("a nested IN query follows the confirmed relationship and filters before applying a top-N limit", (t) => {
    const db = openData()
    t.after(() => db.close())
    const text = `SELECT id, CASE WHEN amount >= 20 THEN 'high' ELSE 'low' END AS tier
        FROM sales WHERE region_id IN (SELECT id FROM regions WHERE label = 'East') ORDER BY id DESC LIMIT 1`
    assert.throws(() => compileDataset(text, tables, "sqlite"))
    assert.throws(() => compileDataset(text.replace("region_id IN", "id IN"), tables, "sqlite", relations))
    const selection = querySchema.parse({ ...query, sql: text, fields: ["id", "tier"] })
    const rows = compileQuery(source, selection, tables, "rows", relations)
    assert.deepEqual(db.prepare(rows.sql).all(...rows.parameters), [{ id: 2, tier: "low" }])
    const total = compileQuery(source, selection, tables, "tableTotal", relations)
    assert.deepEqual(db.prepare(total.sql).all(...total.parameters), [{ count: 1 }])
})

test("SQL must stay in the authorized projection, join mapping, source and read lane", () => {
    for (const text of [
        "SELECT private_field FROM sales", "SELECT id FROM sales WHERE private_field IS NOT NULL",
        "SELECT SUM(private_field) AS total FROM sales", "SELECT id FROM (SELECT private_field AS id FROM sales) q",
        "SELECT id FROM sales WHERE id IN (SELECT private_field FROM sales)",
        "SELECT * FROM sales", "SELECT id FROM other.sales", "SELECT id FROM sales; DELETE FROM sales",
        "INSERT INTO sales(id) VALUES (1)", "DELETE FROM sales", "UPDATE sales SET amount=0",
        "SELECT id FROM sales FOR UPDATE", "SELECT id INTO OUTFILE 'x' FROM sales",
        "SELECT load_extension('x') AS x FROM sales", "SELECT id FROM sales UNION ALL SELECT id FROM hidden",
        "SELECT s.id FROM sales s LEFT JOIN regions r ON s.id = r.id",
    ]) assert.throws(() => compileDataset(text, tables, source.engine, relations), text)
    assert.throws(() => compileDataset(sql, tables, source.engine))
    assert.throws(() => compileQuery(source, { ...query, datasourceId: randomUUID() }, tables, "rows", relations))
    assert.throws(() => resolveQueryTable({ ...query, table: "regions" }, tables, source.engine, relations))
    assert.throws(() => resolveQueryTable({ ...query, fields: query.fields.toReversed() }, tables, source.engine, relations))
    assert.throws(() => compileQuery(source, query, tables, "rows", relations, { rowIdentity: { field: "area", value: "East" } }))
    assert.throws(() => compileQuery(source, query, tables, "rows", relations, { table: { search: { fields: ["amount"], value: "1" } } }))
})

function report(id: string, value: string) {
    return workspaceDocumentSchema.parse({
        ...documentFor(id), version: 2,
        queries: [{ ...documentFor(id).queries[0], sql: `SELECT id, name, status FROM records WHERE name = '${value}'` }],
    })
}

test("visible SQL changes are distinguished from private filter restoration and cannot bypass binding checks", () => {
    const value = randomUUID()
    const original = report(source.id, value)
    const { current, values } = redactFilters(original)
    assert.ok(current)
    assert.equal(current.queries[0]?.sql, original.queries[0]?.sql)
    assert.match(current.queries[0]!.sql!, new RegExp(value))
    const schema: TableInfo[] = [{ name: "records", columns: [
        { name: "id", type: "INTEGER", primaryKeyPosition: 1 }, { name: "name", type: "TEXT" }, { name: "status", type: "TEXT" },
    ] }]
    const compile = (doc: typeof current) => compileQuery(source, doc.queries[0]!, schema)
    assert.doesNotThrow(() => compile(current))
    assert.deepEqual(restoreFilters({ ...current, title: "Renamed" }, values), { ...original, title: "Renamed" })
    for (const change of [{ table: "other" }, { fields: ["id"] }, { datasourceId: randomUUID() }]) {
        const edited = structuredClone(current)
        Object.assign(edited.queries[0]!, change)
        const restored = restoreFilters(edited, values, { review() { assert.fail("SQL cannot be released by a filter confirmation") } })
        assert.throws(() => compile(restored))
    }
    const fresh = structuredClone(current)
    fresh.queries[0]!.sql = "SELECT id, name, status FROM records"
    assert.equal(queryBindingChange(current.queries[0]!, fresh.queries[0]!), "修改了 SQL 查询")
    const proposed = restoreFilters(fresh, values, { review() { assert.fail("Replacement must use SQL review") } })
    assert.deepEqual(proposed, fresh)
    assert.ok(!JSON.stringify(proposed).includes(value))
})

test("preview, save, update and history read the correct SQL revision and hide private literals in layout", async (t) => {
    const { app, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const [first, second] = [randomUUID(), randomUUID()]
    const id = await createSource(cookie, "local", createSqliteFile("active", [first, second]))
    const document = report(id, first)
    const post = (suffix: string, payload: object) => app.inject({
        method: "POST", url: "/api/workspaces" + suffix, headers: {
            ...headers, "idempotency-key": randomUUID(),
            ...(suffix.endsWith("/versions/query") && { [VERSION_READ_HEADER]: randomUUID() }),
        }, payload,
    })
    const preview = await post("/preview", { componentId: "table", document })
    assert.equal(preview.statusCode, 200, preview.body)
    assert.deepEqual(preview.json().rows, [{ id: 1, name: first, status: "active" }])
    const create = await post("", document)
    assert.equal(create.statusCode, 201, create.body)
    const saved = workspaceResponseSchema.parse(create.json())
    const path = "/" + saved.id
    const update = (payload: object) => app.inject({ method: "PUT", url: "/api/workspaces" + path, headers, payload })
    const changed = await update({ revision: saved.revision, document: report(id, second) })
    assert.equal(changed.statusCode, 200, changed.body)
    const { revision } = workspaceResponseSchema.parse(changed.json())
    const history = { revision, targetRevision: saved.revision }
    const current = await post(path + "/query", { componentId: "table", revision })
    assert.deepEqual(current.json().rows, [{ id: 2, name: second, status: "active" }])
    const layout = await post(path + "/versions/preview", history)
    assert.equal(layout.statusCode, 200, layout.body)
    assert.ok(!layout.body.includes(first))
    assert.doesNotMatch(layout.body, /SELECT|WHERE/)
    const earlier = await post(path + "/versions/query", { ...history, componentId: "table" })
    assert.deepEqual(earlier.json().rows, preview.json().rows)
    const restored = await update({ ...history, history: "restore" })
    assert.equal(restored.statusCode, 200, restored.body)
    assert.deepEqual(workspaceResponseSchema.parse(restored.json()).document, document)
    const restricted = await app.inject({
        method: "PUT", headers, url: `/api/datasources/${id}/metadata`,
        payload: { revision: 1, access: { version: 3, tables: [{ name: "records", columns: [readableField("id")] }] },
            tables: [], relations: [] },
    })
    assert.equal(restricted.statusCode, 200, restricted.body)
    const hidden = querySchema.parse({ ...document.queries[0], fields: ["id"], sql: "SELECT id FROM records WHERE name IS NOT NULL" })
    assert.equal((await post("/preview", { document: { ...document, queries: [hidden] }, componentId: "table" })).statusCode, 400)
    assert.equal((await post("", { ...document, queries: [hidden] })).statusCode, 400)
})
