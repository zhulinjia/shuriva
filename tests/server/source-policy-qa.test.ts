import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { buildAiMetadata } from "../../server/datasources/ai-metadata.js"
import { foreignKeyId } from "../../server/datasources/query-relations.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { datasourceSchemaResponse } from "../../shared/schemas/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { VERSION_READ_HEADER } from "../../shared/schemas/workspace-versions.js"
import { createFixture, documentFor, tablePreview, WRITE_HEADERS } from "./fixture.js"

const preview = "/api/workspaces/preview"
const scope = { field: "tenant", value: "east" }
const restricted = /private-a|private-b|west-only|other-tenant|original-secret|sensitive@/
type Response = { statusCode: number; body: string }

function denied(result: Response) {
    assert.ok([400, 403, 409].includes(result.statusCode), result.body)
    assert.doesNotMatch(result.body, restricted)
}

async function setup(t: TestContext) {
    const { app, login, createSource, createSqliteFile } = await createFixture(t)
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
    let revision = 0
    async function setAccess(policy: object, others: object[] = []) {
        const result = await metadata({
            ...emptyDatasourcePreferences(), revision, access: { tables: [{ name: "records", ...policy }, ...others] },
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
    const query = { datasourceId, table: "records", id: "records", fields: ["id", "status"] }
    const read = (patch: object = {}) => post(preview, tablePreview({ ...query, ...patch }))
    const document = workspaceDocumentSchema.parse({ ...documentFor(datasourceId), version: 2, queries: [query] })
    return { app, path, headers, url, datasourceId, query, document, read, post, setAccess, metadata }
}

test("server projection distinguishes hidden-by-default, masked and inaccessible values", async (t) => {
    const { read, setAccess, metadata } = await setup(t)
    await setAccess({ row: scope, columns: [
        { name: "id", defaultVisible: false }, { name: "name", mask: "full" }, { name: "email", mask: "partial" },
        { name: "secret", visible: false }, { name: "status", filter: false, sort: false },
    ] })
    const shown = await read({ fields: ["id", "status", "name", "email"], orderBy: { field: "id", direction: "asc" } })
    assert.equal(shown.statusCode, 200, shown.body)
    assert.doesNotMatch(shown.body, restricted)
    const rows = shown.json<{ rows: { id: number; name: unknown; email: unknown }[] }>().rows
    assert.deepEqual(rows.map(r => r.id), [1, 3])
    assert.ok(rows.every(row => "name" in row && "email" in row))
    denied(await read({ fields: ["secret"] }))
    denied(await read({ filters: [{ field: "secret", operator: "ne", value: null }] }))
    denied(await read({ filters: [{ field: "status", operator: "eq", value: "ok" }] }))
    denied(await read({ orderBy: { field: "status", direction: "desc" } }))
    denied(await metadata({ ...emptyDatasourcePreferences(), access: { tables: [] } }))
    denied(await read({ fields: ["secret"] }))
})

test("restricting a source excludes unapproved views and partial primary keys from AI metadata", async (t) => {
    const { app, url, datasourceId, headers, read, setAccess, metadata } = await setup(t)
    const fields = ["public_value"]
    assert.equal((await read({ table: "summary", fields })).statusCode, 200)
    await setAccess({ columns: [{ name: "secret", visible: false }] }, [
        { name: "batches", columns: [{ name: "day", ai: false }] },
        { name: "payments", ai: false },
    ])
    const legacy = await metadata({ ...emptyDatasourcePreferences(), revision: 1 })
    assert.equal(legacy.statusCode, 200, legacy.body)
    const response = await app.inject({ method: "GET", url: url + "/schema", headers })
    const schema = datasourceSchemaResponse.parse(response.json())
    const { tables } = buildAiMetadata(schema, schema.preferences, "sqlite", datasourceId)
    assert.deepEqual(tables.find(t => t.name === "batches")?.columns.map(c => [c.name, c.primaryKeyPosition]), [["site", undefined]])
    assert.ok(!tables.some(t => ["payments", "summary"].includes(t.name)))
    denied(await read({ fields: ["secret"] }))
    denied(await read({ table: "summary", fields }))
    denied(await read({ table: "summary", fields, sql: "SELECT public_value FROM summary" }))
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
    await setAccess({ row: scope, columns: [{ name: "status", sort: false, filter: false }] })
    for (const option of options) denied(await load(option))
    for (const [suffix, body] of [
        ["/query", { componentId: "table", revision }], ["/versions/query", versions],
    ] as const) {
        const result = await post(url + suffix, body)
        assert.equal(result.statusCode, 200, result.body)
        assert.doesNotMatch(result.body, restricted)
        assert.deepEqual(result.json().rows, [{ id: 1, status: "ok" }, { id: 3, status: "ok" }])
        assert.deepEqual((await post(url + suffix, body, true)).json(), { total: 2 })
    }
    await setAccess({ read: false })
    denied(await load({ pageSize: 2 }))
    denied(await post(url + "/versions/query", versions))
    denied(await post(url + "/duplicate", { revision, title: "权限已撤回" }))
})

test("aggregate-only permission applies after the mandatory row restriction", async (t) => {
    const { read, setAccess } = await setup(t)
    await setAccess({ row: scope, columns: [{ name: "amount", read: false, aggregate: true }, { name: "id", aggregate: false }] })
    const summed = await read({ fields: ["total"], aggregates: [{ field: "amount", fn: "sum", as: "total" }] })
    assert.equal(summed.statusCode, 200, summed.body)
    assert.deepEqual(summed.json().rows, [{ total: 20 }])
    denied(await read({ fields: ["amount"] }))
    denied(await read({ fields: ["id"], filters: [{ field: "amount", operator: "gt", value: 5 }] }))
    denied(await read({ fields: ["total"], aggregates: [{ field: "id", fn: "sum", as: "total" }] }))
    denied(await read({ fields: ["x"], sql: "SELECT amount AS x FROM records" }))
})

test("SQL dependencies honor every source row scope, including joins and protected predicates", async (t) => {
    const { read, setAccess } = await setup(t)
    const joined = "SELECT r.id AS x FROM records r INNER JOIN payments p ON r.id=p.record_id ORDER BY x"
    const sql = (sql: string) => read({ fields: ["x"], sql })
    assert.equal((await sql(joined)).statusCode, 200)
    await setAccess({ row: scope, columns: [
        { name: "secret", read: false }, { name: "email", mask: "partial" }, { name: "status", filter: false },
    ] }, [{ name: "payments", row: scope }])
    for (const input of [
        "SELECT id AS x FROM records WHERE secret IS NOT NULL",
        "SELECT id AS x FROM records WHERE status='ok'",
        "SELECT LOWER(email) AS x FROM records",
        "WITH source AS (SELECT secret AS x FROM records) SELECT x FROM source",
    ]) denied(await sql(input))
    for (const [input, expected] of [
        ["SELECT id AS x FROM records ORDER BY x", [{ x: 1 }, { x: 3 }]],
        ["SELECT SUM(amount) AS x FROM records", [{ x: 20 }]],
        [joined, [{ x: 3 }]],
    ] as const) {
        const result = await sql(input)
        if (result.statusCode !== 200) denied(result)
        else assert.deepEqual(result.json().rows, expected)
    }
})

test("lookup aliases cannot hide the underlying field from aggregate authorization", async (t) => {
    const { read, setAccess, datasourceId } = await setup(t)
    const relationId = foreignKeyId(datasourceId, {
        fromTable: "payments", toTable: "records", mappings: [{ from: "record_id", to: "id" }],
    })
    const maximum = (field: string) => read({
        table: "payments", fields: ["result"],
        lookup: { relationId, fields: [{ field, as: "joined_value" }] },
        aggregates: [{ fn: "max", field: "joined_value", as: "result" }],
    })
    const prior = await maximum("secret")
    assert.equal(prior.statusCode, 200, prior.body)
    assert.deepEqual(prior.json().rows, [{ result: "original-secret" }])
    await setAccess({ columns: [{ name: "secret", read: false }, { name: "name", mask: "full" }] })
    denied(await maximum("secret"))
    denied(await maximum("name"))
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
    await setAccess({ row: scope })
    const { executionId, token } = ticket.json<{ executionId: string; token: string }>()
    const stale = await request("execute", { executionId, token, confirmed: true })
    if (stale.statusCode === 200) assert.equal(stale.json().state, "failed")
    else denied(stale)
    assert.equal((await authorize()).statusCode, 200)
    assert.equal((await prepare(1)).statusCode, 200)
    denied(await prepare(2))
    for (const policy of [{ columns: [{ name: "status", write: false }] }, { update: false }, { columns: [{ name: "status", mask: "full" }] }]) {
        await setAccess(policy)
        const renewed = await authorize()
        if (renewed.statusCode !== 200) denied(renewed)
        denied(await prepare(1))
    }
    const db = new Database(path, { readonly: true })
    try { assert.deepEqual(db.prepare("SELECT status FROM records ORDER BY id").pluck().all(), ["ok", "other-tenant", "ok"]) }
    finally { db.close() }
})
