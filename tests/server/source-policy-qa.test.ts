import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { buildAiMetadata } from "../../server/datasources/ai-metadata.js"
import { nativeQuery, readableField } from "../fixtures/native-query.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { datasourceSchemaResponse } from "../../shared/schemas/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { VERSION_READ_HEADER } from "../../shared/schemas/workspace-versions.js"
import { createFixture, documentFor, tablePreview, WRITE_HEADERS } from "./fixture.js"

const preview = "/api/workspaces/preview"
const columns = (...names: string[]) => names.map(readableField)
const restricted = /private-a|private-b|west-only|other-tenant|original-secret|sensitive@/
type Response = { statusCode: number; body: string }

function denied(result: Response) {
    assert.ok([400, 403, 409].includes(result.statusCode), result.body)
    assert.doesNotMatch(result.body, restricted)
}

async function setup(t: TestContext) {
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const path = createSqliteFile("ok", ["private-a", "west-only", "private-b"])
    const db = new Database(path)
    try {
        db.exec(`
            ALTER TABLE records ADD COLUMN tenant TEXT COLLATE NOCASE NOT NULL DEFAULT 'east';
            ALTER TABLE records ADD COLUMN amount INTEGER NOT NULL DEFAULT 10;
            ALTER TABLE records ADD COLUMN secret TEXT DEFAULT 'original-secret';
            ALTER TABLE records ADD COLUMN email TEXT DEFAULT 'sensitive@example.com';
            UPDATE records SET amount=90, tenant='EAST', status='other-tenant' WHERE id=2;
            CREATE TABLE payments (id INTEGER PRIMARY KEY, record_id INTEGER REFERENCES records(id), tenant TEXT, amount INTEGER);
            INSERT INTO payments VALUES(1,1,'west',90),(2,2,'east',80),(3,3,'east',50);
            CREATE VIEW summary AS SELECT id, secret AS public_value FROM records;
            CREATE TABLE batches (site INTEGER, day TEXT, PRIMARY KEY(site, day));
        `)
    } finally { db.close() }
    const datasourceId = await createSource(cookie, "test", path)
    const url = "/api/datasources/" + datasourceId
    const metadata = (payload: object) => app.inject({ method: "PUT", url: url + "/metadata", headers, payload })
    let revision = (await app.inject({ method: "GET", url: url + "/schema", headers })).json().preferences.revision
    async function setAccess(policy: object, others: object[] = []) {
        const result = await metadata({
            ...emptyDatasourcePreferences(), revision, access: { version: 3, tables: [{ name: "records", ...policy }, ...others] },
        })
        assert.equal(result.statusCode, 200, result.body)
        assert.equal(result.json().revision, ++revision)
    }
    const post = (url: string, payload: object, total = false) => app.inject({
        method: "POST", url, payload, headers: {
            ...headers, ...(total && { "x-shuriva-page-info": "total" }),
            ...(url.endsWith("/versions/query") && { [VERSION_READ_HEADER]: randomUUID() }),
        },
    })
    const query = nativeQuery(datasourceId, "SELECT id, status FROM records", "records", ["id", "status"], { id: "records" })
    const read = (patch: object = {}) => post(preview, tablePreview({ ...query, ...patch }))
    const document = workspaceDocumentSchema.parse({ ...documentFor(datasourceId), version: 3, queries: [query] })
    return { app, storage, path, headers, url, datasourceId, query, document, read, post, setAccess, metadata }
}

test("retired source rules are rejected without rewriting metadata or discarding saved settings", async t => {
    const { app, storage, headers, url, datasourceId, metadata } = await setup(t)
    const read = () => app.inject({ url: url + "/schema", headers })
    const schema = datasourceSchemaResponse.parse((await read()).json())
    const { revision, ...settings } = schema.preferences
    assert.equal((await metadata({ ...schema.preferences, semantics: [] })).statusCode, 400)
    assert.deepEqual((await read()).json().preferences, schema.preferences)
    assert.ok(!datasourceSchemaResponse.safeParse({ ...schema, ruleHistory: [] }).success)
    assert.ok(!datasourceSchemaResponse.safeParse({ ...schema, tables: [{ ...schema.tables[0], businessRules: [] }] }).success)

    const payload = storage.seal({ ...settings, semantics: [] })
    storage.db.prepare("UPDATE datasource_metadata SET encrypted_payload = ? WHERE datasource_id = ?").run(payload, datasourceId)
    assert.equal((await read()).statusCode, 409)
    assert.equal((await metadata(schema.preferences)).statusCode, 409)
    const stored = storage.db.prepare("SELECT revision, encrypted_payload FROM datasource_metadata WHERE datasource_id = ?").get(datasourceId)
    assert.deepEqual(stored, { revision, encrypted_payload: payload })
})

test("retired access formats and forged automatic grants never overwrite the stored source policy", async t => {
    const { app, headers, url, metadata, setAccess } = await setup(t)
    await setAccess({ columns: columns("id", "status") })
    const current = async () => datasourceSchemaResponse.parse((await app.inject({ url: url + "/schema", headers })).json()).preferences
    const saved = await current()
    for (const access of [
        { version: 2, tables: [{ name: "records", columns: [{ name: "secret", ai: true }] }] },
        { version: 3, tables: [{ name: "records", columns: [{ ...readableField("status"), ai: true }] }] },
        { version: 3, tables: [{ name: "records", columns: [{ ...readableField("status"), allowAiValues: true }] }] },
    ]) {
        assert.equal((await metadata({ ...saved, access })).statusCode, 400)
        assert.deepEqual(await current(), saved)
    }
    const manual = { ...readableField("status"), permissionOrigin: "user", allowAiValues: true }
    await setAccess({ columns: [readableField("id"), manual] })
    assert.deepEqual((await current()).access.tables[0]?.columns, [readableField("id"), manual])
})

test("a column read grant covers SQL expressions and predicates but never authorizes another field", async t => {
    const { read, setAccess, metadata } = await setup(t)
    await setAccess({ columns: columns("id", "status") })
    const shown = await read({ sql: "SELECT id, status FROM records ORDER BY id" })
    assert.equal(shown.statusCode, 200, shown.body)
    assert.deepEqual(shown.json().rows.map((row: { id: number }) => row.id), [1, 2, 3])
    for (const sql of [
        "SELECT secret AS status FROM records",
        "SELECT COUNT(secret) AS status FROM records",
        "SELECT id AS status FROM records WHERE secret IS NOT NULL",
        "SELECT id AS status FROM records ORDER BY secret",
    ]) denied(await read({ fields: ["status"], sql }))
    denied(await metadata({ ...emptyDatasourcePreferences(), access: { tables: [] } }))
    denied(await read({ fields: ["secret"], sql: "SELECT secret FROM records" }))
})

test("a restricted source excludes unapproved views and incomplete primary keys from AI metadata", async t => {
    const { app, url, datasourceId, headers, read, setAccess } = await setup(t)
    const view = { table: "summary", fields: ["public_value"], sql: "SELECT public_value FROM summary" }
    assert.equal((await read(view)).statusCode, 200)
    await setAccess({ columns: columns("id") }, [
        { name: "batches", columns: columns("site") },
    ])
    const response = await app.inject({ method: "GET", url: url + "/schema", headers })
    const schema = datasourceSchemaResponse.parse(response.json())
    const { tables } = buildAiMetadata(schema, schema.preferences, "sqlite", datasourceId)
    assert.deepEqual(tables.find(t => t.name === "batches")?.columns.map(c => [c.name, c.primaryKeyPosition]), [["site", undefined]])
    assert.ok(!tables.some(t => ["payments", "summary"].includes(t.name)))
    denied(await read(view))
})

test("saved pages, totals, runtime options and historical results recheck current source access", async (t) => {
    const { document, post, setAccess } = await setup(t)
    const saved = await post("/api/workspaces", document)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    const url = "/api/workspaces/" + id
    const load = (table: object) => post(url + "/query", { revision, componentId: "table", params: { table } })
    const versions = { componentId: "table", revision, targetRevision: revision }
    const options = [
        { search: { fields: ["status"], value: "ok" } },
        { sorts: [{ field: "status", direction: "asc" }] },
        { where: { join: "or", groups: [{ join: "and", rules: [{ field: "status", operator: "eq", values: ["ok"] }] }] } },
    ]
    for (const option of options) assert.equal((await load(option)).statusCode, 200)
    await setAccess({ columns: columns("id") })
    for (const option of options) denied(await load(option))
    denied(await post(url + "/query", { componentId: "table", revision }))
    denied(await post(url + "/query", { componentId: "table", revision }, true))
    denied(await post(url + "/versions/query", versions))
    await setAccess({ columns: columns("id", "status") })
    const restored = await post(url + "/versions/query", versions)
    assert.equal(restored.statusCode, 200, restored.body)
    assert.equal(restored.json().rows.length, 3)
})

test("SQL joins and aggregates use only approved physical columns and never inject row filters", async t => {
    const { read, setAccess } = await setup(t)
    const joined = { fields: ["total"], sql: "SELECT SUM(p.amount) AS total FROM records r JOIN payments p ON p.record_id = r.id" }
    await setAccess({ columns: columns("id") }, [{ name: "payments", columns: columns("record_id", "amount") }])
    const total = await read(joined)
    assert.equal(total.statusCode, 200, total.body)
    assert.deepEqual(total.json().rows, [{ total: 220 }])
    const filtered = await read({ ...joined, sql: joined.sql + " WHERE r.id = :id", parameters: { id: 2 } })
    assert.equal(filtered.statusCode, 200, filtered.body)
    assert.deepEqual(filtered.json().rows, [{ total: 80 }])
    for (const allowed of [["record_id"], ["amount"]]) {
        await setAccess({ columns: columns("id") }, [{ name: "payments", columns: columns(...allowed) }])
        denied(await read(joined))
    }
})

test("a source policy can narrow an existing grant and invalidate a pending write", async (t) => {
    const { datasourceId, path, setAccess, post } = await setup(t)
    const request = (action: string, payload: object) => post("/api/database/" + action, payload)
    const grant = { operations: ["update"], columns: ["status"], maxRows: 1 }
    let revision: string | null = null
    async function authorize() {
        const { snapshot } = (await request("grant", { datasourceId, table: "records" })).json()
        const response = await request("authorize", { datasourceId, table: "records", grant, revision, confirmed: true, snapshot })
        if (response.statusCode === 200) revision = response.json().revision
        return response
    }
    const initial = await authorize()
    assert.equal(initial.statusCode, 200, initial.body)
    const prepare = (id: number) => request("prepare", { datasourceId, sql: "UPDATE records SET status='updated' WHERE id=" + id })
    const ticket = await prepare(2)
    assert.equal(ticket.statusCode, 200, ticket.body)
    await setAccess({ columns: columns("id") })
    const { executionId, token } = ticket.json<{ executionId: string; token: string }>()
    const stale = await request("execute", { executionId, token, confirmed: true })
    if (stale.statusCode === 200) assert.equal(stale.json().state, "failed")
    else denied(stale)
    denied(await authorize())
    denied(await prepare(1))
    await setAccess({ columns: columns("id", "status") })
    assert.equal((await authorize()).statusCode, 200)
    assert.equal((await prepare(1)).statusCode, 200)
    const db = new Database(path, { readonly: true })
    try { assert.deepEqual(db.prepare("SELECT status FROM records ORDER BY id").pluck().all(), ["ok", "other-tenant", "ok"]) }
    finally { db.close() }
})
