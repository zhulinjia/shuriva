import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { buildAiMetadata } from "../../server/datasources/ai-metadata.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { databasePreviewSchema, type WriteGrant } from "../../shared/schemas/database.js"
import { datasourceSchemaResponse } from "../../shared/schemas/datasource-metadata.js"
import type { SourceAccess } from "../../shared/schemas/source-access.js"
import { workflowFixture, workflowHttp } from "../fixtures/workflow-pilot.js"
import { createFixture, documentFor, tablePreview, WRITE_HEADERS } from "./fixture.js"

const update = "UPDATE records SET status='changed' WHERE id=1"

function denied(result: { statusCode: number; body: string }) {
    assert.ok([400, 403, 409].includes(result.statusCode), result.body)
    assert.doesNotMatch(result.body, /restricted-one|restricted-two|private-value|阿岚|不可导出/)
}

async function setup(t: TestContext) {
    const { app, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const path = createSqliteFile("private-value", ["restricted-one", "restricted-two"])
    const datasourceId = await createSource(cookie, "first", path)
    const url = "/api/datasources/" + datasourceId
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, headers, payload })
    const read = (patch: object = {}) => post("/api/workspaces/preview", tablePreview({
        datasourceId, table: "records", id: "records", fields: ["id", "name"], ...patch,
    }))
    const table = { datasourceId, table: "records" }
    const snapshot = async () => (await post("/api/database/grant", table)).json().snapshot
    const grant = async (operations: WriteGrant["operations"], revision: string | null = null) => post("/api/database/authorize", {
        ...table, confirmed: true, revision, snapshot: await snapshot(), grant: { operations, columns: ["status"], maxRows: 1 },
    })
    const prepare = (id = datasourceId) => post("/api/database/prepare", { datasourceId: id, sql: update })
    async function savedTable() {
        const saved = await post("/api/workspaces", documentFor(datasourceId))
        assert.equal(saved.statusCode, 201, saved.body)
        const { id, revision } = saved.json<{ id: string; revision: number }>()
        return () => post("/api/workspaces/" + id + "/query", { componentId: "table", revision })
    }
    let revision = 0
    async function save(access?: SourceAccess, aiScope = emptyDatasourcePreferences().aiScope) {
        const result = await app.inject({
            method: "PUT", url: url + "/metadata", headers,
            payload: { ...emptyDatasourcePreferences(), revision, access, aiScope },
        })
        assert.equal(result.statusCode, 200, result.body)
        assert.equal(result.json().revision, ++revision)
        const response = await app.inject({ method: "GET", url: url + "/schema", headers })
        assert.equal(response.statusCode, 200, response.body)
        const schema = datasourceSchemaResponse.parse(response.json())
        assert.deepEqual(schema.preferences.access, access)
        assert.deepEqual(schema.preferences.aiScope, aiScope)
        return buildAiMetadata(schema, schema.preferences, "sqlite", datasourceId)
    }
    return { path, table, post, read, save, savedTable, grant, prepare, second: () => createSource(cookie, "second", path) }
}

test("blocked defaults cover saved pages, SQL and new tables, with explicit read exceptions scoped to one source", async (t) => {
    const { path, read, save, savedTable, second } = await setup(t)
    const other = await second()
    const load = await savedTable()
    assert.equal((await load()).statusCode, 200)
    const sql = "SELECT id, name FROM records"
    assert.equal((await read({ sql })).statusCode, 200)
    assert.deepEqual((await save({ tableDefault: "blocked", tables: [] })).tables, [])
    denied(await load())
    denied(await read())
    denied(await read({ sql }))
    const db = new Database(path)
    try {
        db.exec(`
            ALTER TABLE records ADD COLUMN derived TEXT GENERATED ALWAYS AS (lower(status));
            CREATE TABLE later AS SELECT id, name FROM records;
            CREATE VIEW report AS SELECT id, name FROM records;
        `)
    } finally { db.close() }
    for (const table of ["records", "later", "report"]) {
        assert.equal((await read({ table, datasourceId: other })).statusCode, 200)
        denied(await read({ table }))
    }
    const allow = await save({ tableDefault: "blocked", tables: [
        { name: "records", read: true, row: { field: "id", value: 2 }, columns: [{ name: "status", visible: false }] },
        { name: "later", ai: true, export: true, columns: [{ name: "name", read: true }] },
    ] })
    assert.deepEqual(allow.tables.map(item => item.name), ["records"])
    assert.deepEqual(allow.tables[0]?.columns.map(c => c.name), ["id", "name"])
    assert.deepEqual((await read()).json().rows, [{ id: 2, name: "restricted-two" }])
    denied(await read({ table: "later" }))
    denied(await read({ fields: ["derived"] }))
    denied(await read({ fields: ["status"] }))
    denied(await load())
    await save({ tableDefault: "request", tables: [{ name: "records", read: true, visible: false }] })
    denied(await read())
    denied(await read({ table: "report" }))
    assert.equal((await read({ table: "later" })).statusCode, 200)
})

test("excluding an entire table from AI overrides explicit field selection without changing saved access", async (t) => {
    const { path, read, save, savedTable } = await setup(t)
    const db = new Database(path)
    try {
        db.exec(`
            CREATE TABLE linked(id INTEGER PRIMARY KEY, record_id INTEGER REFERENCES records(id));
            INSERT INTO linked VALUES (1,1);
        `)
    } finally { db.close() }
    const load = await savedTable()
    const baseline = await load()
    assert.equal(baseline.statusCode, 200)
    assert.match(baseline.body, /restricted-one/)
    for (const mode of ["all", "selected"] as const) {
        const tables = mode === "selected" ? [
            { name: "records", columns: ["id", "name"] }, { name: "linked", columns: ["id", "record_id"] },
        ] : []
        const ai = await save(undefined, { mode, tables, excludedTables: ["records"] })
        assert.deepEqual(ai.tables.map(item => item.name), ["linked"])
        assert.deepEqual(ai.relations, [])
        denied(await read())
        denied(await read({ sql: "SELECT id, name FROM records" }))
        assert.equal((await read({ table: "linked", fields: ["id"] })).statusCode, 200)
        assert.deepEqual((await load()).json().rows, baseline.json().rows)
    }
})

test("read access alone cannot issue a write grant, and operation exceptions require their own grant", async (t) => {
    const { save, grant, prepare, post, table, read } = await setup(t)
    for (const tableDefault of ["query", "blocked"] as const) {
        await save({ tableDefault, tables: tableDefault === "query" ? [] : [{ name: "records", read: true }] })
        assert.equal((await read()).statusCode, 200)
        for (const operation of ["insert", "update", "delete"] as const) denied(await grant([operation]))
        denied(await prepare())
        const { snapshot, editor, ...ungranted } = (await post("/api/database/grant", table)).json()
        assert.ok(snapshot)
        assert.ok(editor?.columns.length)
        assert.deepEqual(ungranted, { status: "none", grant: null, revision: null })
    }
    await save({ tableDefault: "blocked", tables: [{ name: "records", read: true, update: true }] })
    denied(await grant(["update", "delete"]))
    denied(await prepare())
    const authorized = await grant(["update"])
    assert.equal(authorized.statusCode, 200, authorized.body)
    assert.equal((await prepare()).statusCode, 200)
    await save({ tableDefault: "query", tables: [{ name: "records", update: true }] })
    denied(await prepare())
    const renewed = await grant(["update"], authorized.json().revision)
    assert.equal(renewed.statusCode, 200, renewed.body)
    assert.equal((await prepare()).statusCode, 200)
})

test("request mode is not a grant, and a pending receipt is invalid after tightening the default", async (t) => {
    const { save, grant, prepare, post, second, path } = await setup(t)
    const other = await second()
    await save({ tableDefault: "request", tables: [{ name: "records", delete: false }] })
    denied(await grant(["delete"]))
    denied(await prepare())
    const authorized = await grant(["update"])
    assert.equal(authorized.statusCode, 200, authorized.body)
    denied(await prepare(other))
    const preview = await prepare()
    assert.equal(preview.statusCode, 200, preview.body)
    const { executionId, token } = databasePreviewSchema.parse(preview.json())
    denied(await post("/api/database/execute", { executionId, token, confirmed: false }))
    await save({ tableDefault: "query", tables: [] })
    denied(await prepare())
    denied(await grant(["update"], authorized.json().revision))
    const stale = await post("/api/database/execute", { executionId, token, confirmed: true })
    if (stale.statusCode === 200) assert.equal(stale.json().state, "failed")
    else denied(stale)
    const db = new Database(path, { readonly: true })
    try {
        assert.deepEqual(db.prepare("SELECT status FROM records ORDER BY id").pluck().all(), ["private-value", "private-value"])
    } finally { db.close() }
})

test("grant checks match preview visibility and scope while allowing filter-only columns", async t => {
    const { save, post, table, grant, prepare } = await setup(t)
    const authorize = async (scope?: WriteGrant["scope"]) => post("/api/database/authorize", {
        ...table, confirmed: true, revision: null, snapshot: (await post("/api/database/grant", table)).json().snapshot,
        grant: { operations: ["update"], columns: ["name", "status"], maxRows: 1, scope },
    })
    for (const field of [{ name: "id", visible: false }, { name: "status", mask: "full" as const },
        { name: "status", read: false }, { name: "status", write: false }]) {
        await save({ tableDefault: "request", tables: [{ name: table.table, columns: [field] }] })
        denied(await grant(["update"]))
    }
    await save({ tables: [{ name: table.table, row: { field: "name", value: "one" }, columns: [{ name: "name", write: false }] }] })
    denied(await post("/api/database/authorize", {
        ...table, confirmed: true, revision: null, snapshot: (await post("/api/database/grant", table)).json().snapshot,
        grant: { operations: ["insert"], columns: ["name", "status"], maxRows: 1 },
    }))
    await save({ tables: [{ name: table.table, row: { field: "id", value: 1 }, columns: [{ name: "name", write: false }] }] })
    denied(await grant(["insert"]))
    denied(await authorize({ field: "id", value: 2 }))
    assert.equal((await authorize({ field: "id", value: 1 })).statusCode, 200)
    assert.equal((await prepare()).statusCode, 200)
    denied(await post("/api/database/prepare", { datasourceId: table.datasourceId, sql: "UPDATE records SET name='x' WHERE id=1" }))
})

test("source export denial caps existing CSV grants even on tables explicitly marked exportable", async (t) => {
    const fixture = await workflowFixture(t)
    const { app, session, post, base } = await workflowHttp(fixture)
    fixture.resources.defer(() => app.close())
    let revision = 0
    async function save(access: SourceAccess) {
        const saved = await app.inject({
            method: "PUT", url: "/api/datasources/" + fixture.sourceId + "/metadata", headers: { ...WRITE_HEADERS, cookie: session },
            payload: { ...emptyDatasourcePreferences(), revision, access },
        })
        assert.equal(saved.statusCode, 200, saved.body)
        assert.equal(saved.json().revision, ++revision)
    }
    const prepare = () => post(base + "csv/export/prepare", { revision: 1, params: { offset: 0 }, idempotencyKey: randomUUID() })
    assert.equal((await prepare()).statusCode, 200)
    await save({ exportDefault: false, tables: [] })
    denied(await prepare())
    await save({ exportDefault: false, tables: [{ name: "payments", read: true, export: true }] })
    denied(await prepare())
    await save({ exportDefault: true, tables: [{ name: "payments", export: false }] })
    denied(await prepare())
    await save({ exportDefault: true, tables: [{ name: "payments", columns: [{ name: "buyer", export: false }] }] })
    const final = await prepare()
    assert.equal(final.statusCode, 200, final.body)
    assert.deepEqual(final.json().columns, ["id"])
})
