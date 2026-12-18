import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { buildAiMetadata } from "../../server/datasources/ai-metadata.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { datasourceSchemaResponse } from "../../shared/schemas/datasource-metadata.js"
import type { SourceAccess } from "../../shared/schemas/source-access.js"
import { createFixture, documentFor, tablePreview, WRITE_HEADERS } from "./fixture.js"

const rawValues = /private-one|private-two|confidential|hidden-dynamic/

function denied(response: { statusCode: number; body: string }) {
    assert.ok([400, 403, 409].includes(response.statusCode), response.body)
    assert.doesNotMatch(response.body, rawValues)
}

async function setup(t: TestContext) {
    const { app, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const path = createSqliteFile("confidential", ["private-one", "private-two"])
    const datasourceId = await createSource(cookie, "first", path)
    const url = "/api/datasources/" + datasourceId
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload, headers })
    const read = (fields: string[], patch: object = {}) =>
        post("/api/workspaces/preview", tablePreview({ id: "records", datasourceId, table: "records", fields, ...patch }))
    let revision = 0
    const put = (access?: object, aiScope = emptyDatasourcePreferences().aiScope) => app.inject({
        method: "PUT", url: url + "/metadata", headers,
        payload: { ...emptyDatasourcePreferences(), revision, access, aiScope },
    })
    async function save(access?: SourceAccess, aiScope = emptyDatasourcePreferences().aiScope) {
        const saved = await put(access, aiScope)
        assert.equal(saved.statusCode, 200, saved.body)
        assert.equal(saved.json().revision, ++revision)
        const response = await app.inject({ method: "GET", url: url + "/schema", headers })
        assert.equal(response.statusCode, 200, response.body)
        const schema = datasourceSchemaResponse.parse(response.json())
        assert.deepEqual(schema.preferences.access, access, "Store the policy, not the list of resolved columns")
        assert.deepEqual(schema.preferences.aiScope, aiScope)
        return buildAiMetadata(schema, schema.preferences, "sqlite", datasourceId).tables
    }
    return { path, datasourceId, post, save, read, put, connectSecond: () => createSource(cookie, "second", path) }
}

test("AI exclusions survive explicit selection without enabling an access policy or blocking an existing view", async (t) => {
    const { path, post, datasourceId, save, read } = await setup(t)
    const db = new Database(path)
    try {
        db.exec("CREATE VIEW saved_report AS SELECT id, name, status FROM records")
    } finally { db.close() }
    const document = documentFor(datasourceId)
    document.queries[0]!.table = "saved_report"
    const workspace = await post("/api/workspaces", document)
    assert.equal(workspace.statusCode, 201, workspace.body)
    const { id, revision } = workspace.json<{ id: string; revision: number }>()
    const load = () => post("/api/workspaces/" + id + "/query", { componentId: "table", revision })
    const baseline = await load()
    assert.equal(baseline.statusCode, 200, baseline.body)
    assert.match(baseline.body, /private-one/)
    const excluded = ["records", "saved_report"].map(name => ({ name, columns: ["name"] }))
    for (const mode of ["all", "selected"] as const) {
        const tables = mode === "all" ? [] : excluded.map(({ name }) => ({ name, columns: ["id", "name"] }))
        const metadata = await save(undefined, { mode, tables, excluded })
        for (const { name: table } of excluded) {
            const columns = metadata.find(item => item.name === table)?.columns
            assert.deepEqual(columns?.map(column => column.name), mode === "all" ? ["id", "status"] : ["id"])
            denied(await read(["name"], { table }))
            assert.equal((await read(["id"], { table })).statusCode, 200)
        }
        const saved = await load()
        assert.equal(saved.statusCode, 200, saved.body)
        assert.deepEqual(saved.json().rows, baseline.json().rows, "AI scope must not revoke the administrator's saved view")
    }
})

test("source defaults apply without table entries, including after schema changes, and are scoped by source ID", async (t) => {
    const { path, connectSecond, read, save } = await setup(t)
    const second = await connectSecond()
    const sql = { sql: "SELECT name FROM records" }
    assert.equal((await read(["name"], sql)).statusCode, 200)
    assert.deepEqual(await save({ fieldDefault: "blocked", tables: [] }), [])
    denied(await read(["name"]))
    denied(await read(["name"], sql))
    const db = new Database(path)
    try {
        db.exec(`
            ALTER TABLE records ADD COLUMN extra TEXT DEFAULT 'hidden-dynamic';
            CREATE TABLE more AS SELECT extra FROM records;
        `)
    } finally { db.close() }
    for (const table of ["records", "more"]) {
        const allowed = await read(["extra"], { table, datasourceId: second })
        assert.equal(allowed.statusCode, 200, allowed.body)
        assert.match(allowed.body, /hidden-dynamic/)
        denied(await read(["extra"], { table }))
    }
    const tables = await save({ fieldDefault: "blocked", tables: [{ name: "records", fieldDefault: "standard" }] })
    assert.deepEqual(tables.map(table => table.name), ["records"])
    assert.equal((await read(["extra"])).statusCode, 200)
    denied(await read(["extra"], { table: "more" }))
})

test("explicit fields override the table default but AI alone cannot reopen a blocked field", async (t) => {
    const { save, read, put } = await setup(t)
    const columns = [{ name: "name", ai: true }, { name: "id", read: true }, { name: "status", ai: false }]
    const tables = await save({ fieldDefault: "standard", tables: [{ name: "records", fieldDefault: "blocked", columns }] })
    assert.deepEqual(tables[0]?.columns.map(c => c.name), ["id"])
    assert.equal((await read(["id"])).statusCode, 200)
    denied(await read(["name"]))
    denied(await read(["id"], { filters: [{ field: "status", operator: "eq", value: "confidential" }] }))
    denied(await put({ fieldDefault: "unknown", tables: [] }))
    denied(await read(["name"]))
    await save({ tables: [{ name: "records", read: false, fieldDefault: "standard", columns }] })
    denied(await read(["id"]))
})

test("an inherited aggregate permits sums without granting raw values, extrema, filtering or SQL access", async (t) => {
    const { save, read } = await setup(t)
    const tables = await save({ fieldDefault: "aggregate", tables: [] })
    const field = tables[0]?.columns.find(column => column.name === "id")
    assert.equal(field?.capabilities?.read, false)
    assert.equal(field?.capabilities?.aggregate, true)
    const aggregate = (fn: string) => ({ aggregates: [{ field: "id", fn, as: "total" }] })
    const sum = await read(["total"], aggregate("sum"))
    assert.equal(sum.statusCode, 200, sum.body)
    assert.deepEqual(sum.json().rows, [{ total: 3 }])
    denied(await read(["id"]))
    denied(await read(["total"], aggregate("min")))
    denied(await read(["total"], { ...aggregate("sum"), filters: [{ field: "id", operator: "eq", value: 1 }] }))
    denied(await read(["id"], { sql: "SELECT id FROM records" }))
})

test("saved pages resolve defaults and explicit column restrictions at each read without mutating the workspace", async (t) => {
    const { datasourceId, post, save, read } = await setup(t)
    const saved = await post("/api/workspaces", documentFor(datasourceId))
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    const load = () => post("/api/workspaces/" + id + "/query", { componentId: "table", revision })
    await save({ fieldDefault: "hidden", tables: [] })
    const hidden = await load()
    assert.equal(hidden.statusCode, 200, hidden.body)
    assert.deepEqual(hidden.json().defaultHidden, ["id", "name", "status"])
    assert.match(hidden.body, /private-one/)
    await save({ fieldDefault: "full", tables: [{ name: "records", fieldDefault: "partial", columns: [{ name: "id", read: true }] }] })
    const masked = await load()
    assert.equal(masked.statusCode, 200, masked.body)
    assert.doesNotMatch(masked.body, rawValues)
    assert.deepEqual(masked.json().rows[0], { id: 1, name: "p***e", status: "c***l" })
    denied(await read(["name"], { orderBy: { field: "name", direction: "asc" } }))
    await save({ fieldDefault: "full", tables: [] })
    const full = await load()
    assert.equal(full.statusCode, 200, full.body)
    assert.deepEqual(full.json().rows[0], { id: "***", name: "***", status: "***" })
    await save({ fieldDefault: "blocked", tables: [] })
    denied(await load())
    await save({ tables: [{ name: "records", columns: [{ name: "name", visible: false }, { name: "status", mask: "full" }] }] })
    denied(await load())
    const restricted = await read(["id", "status"])
    assert.equal(restricted.statusCode, 200, restricted.body)
    assert.deepEqual(restricted.json().rows[0], { id: 1, status: "***" })
})
