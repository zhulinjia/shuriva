import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { nativeQuery, readableField } from "../fixtures/native-query.js"
import { profileResponseSchema } from "../../shared/schemas/source-insights.js"
import { createFixture, tablePreview, WRITE_HEADERS } from "./fixture.js"

const privateText = /foreign|unlisted|private@example|13912345678|private-row/

async function setup(t: TestContext) {
    const { app, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const path = createSqliteFile("ok", [])
    function change(sql: string) {
        const db = new Database(path)
        try { db.exec(sql) } finally { db.close() }
    }
    change(`
        ALTER TABLE records ADD COLUMN tenant TEXT COLLATE NOCASE DEFAULT 'east';
        ALTER TABLE records ADD COLUMN score INTEGER;
        ALTER TABLE records ADD COLUMN email TEXT DEFAULT 'private@example.com';
        ALTER TABLE records ADD COLUMN phone TEXT DEFAULT '13912345678';
        INSERT INTO records(status, score, tenant) VALUES ('foreign', 990, 'EAST'), ('unlisted', -999, 'west');
        INSERT INTO records(status, score) VALUES
            ('open', 3), ('open', 3), ('open', 7), ('closed', 2), ('closed', -3), ('closed', 4), (NULL, NULL);
        UPDATE records SET name='private-row';
    `)
    const datasourceId = await createSource(cookie, "test", path)
    const url = "/api/datasources/" + datasourceId
    let revision = (await app.inject({ method: "GET", url: url + "/schema", headers })).json().preferences.revision
    async function policy(...fields: string[]) {
        const result = await app.inject({
            method: "PUT", url: url + "/metadata", headers,
            payload: { ...emptyDatasourcePreferences(), revision, access: { version: 3, tables: [{ name: "records", columns: fields.map(readableField) }] } },
        })
        assert.equal(result.statusCode, 200, result.body)
        assert.equal(result.json().revision, ++revision)
    }
    async function request(field: string, auth: Record<string, string> = headers, table = "records") {
        const response = await app.inject({ method: "POST", url: url + "/profile", headers: auth, payload: { table, field } })
        assert.doesNotMatch(response.body, privateText)
        return response
    }
    async function profile(field: string) {
        const result = await request(field)
        assert.equal(result.statusCode, 200, result.body)
        return profileResponseSchema.parse(result.json())
    }
    const preview = (field: string, sql?: string, table = "records") => app.inject({
        method: "POST", url: "/api/workspaces/preview", headers,
        payload: tablePreview(nativeQuery(datasourceId, sql ?? `SELECT ${field} FROM ${table}`, table, [field])),
    })
    const describe = () => app.inject({ method: "GET", url: url + "/schema", headers })
    return { request, policy, profile, change, preview, describe }
}

test("local profiles require read access and suppress sensitive values independently of field names", async (t) => {
    const { request, policy, profile, change } = await setup(t)
    async function reject(field: string) {
        const result = await request(field)
        assert.ok([400, 403].includes(result.statusCode), result.body)
    }
    await policy("email", "phone")
    for (const field of ["status", "name", "score", "id", "tenant"]) await reject(field)
    for (const field of ["email", "phone"]) {
        const local = await profile(field)
        assert.equal(local.sensitive, true)
        assert.deepEqual(local.candidates, [])
    }
    change("UPDATE records SET email='enabled'")
    assert.deepEqual((await profile("email")).candidates, ["enabled"])
    await policy("status", "score")
    assert.equal((await request("status", WRITE_HEADERS)).statusCode, 401)
    await policy()
    await reject("status")
})

test("sampling covers the entire table and returns only bounded local enum values", async (t) => {
    const { policy, profile, change } = await setup(t)
    await policy("status", "score")
    const statuses = await profile("status")
    assert.equal(statuses.sampled, 9)
    assert.equal(statuses.nulls, 1)
    assert.equal(statuses.distinct, 4)
    assert.equal(statuses.sensitive, false)
    assert.deepEqual(statuses.candidates.sort(), ["closed", "open"])
    const scores = await profile("score")
    assert.equal(scores.min, -999)
    assert.equal(scores.max, 990)
    assert.equal(scores.distinct, 7)
    assert.deepEqual(scores.candidates, ["3"])
    change("INSERT INTO records(status) VALUES ('rare')")
    assert.ok(!(await profile("status")).candidates.includes("rare"))
    change(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<225)
        INSERT INTO records(status) SELECT 'status_' || x FROM n`)
    const large = await profile("status")
    assert.equal(large.sampled, 200)
    assert.deepEqual(large.candidates, [])
})

test("sensitive content suppresses enum candidates and numeric ranges", async (t) => {
    const { policy, profile, change } = await setup(t)
    await policy("status", "score")
    change("UPDATE records SET status='private@example.com' WHERE status='closed'")
    const emails = await profile("status")
    assert.equal(emails.sensitive, true)
    assert.deepEqual(emails.candidates, [])
    change("UPDATE records SET status='13912345678' WHERE status='private@example.com'")
    const phones = await profile("status")
    assert.equal(phones.sensitive, true)
    assert.deepEqual(phones.candidates, [])
    change("UPDATE records SET score=13912345678 WHERE score=3")
    const numeric = await profile("score")
    assert.equal(numeric.sensitive, true)
    assert.equal(numeric.max, undefined)
})

test("a generated column added after policy setup needs its own explicit read grant", async (t) => {
    const { request, policy, profile, change, preview } = await setup(t)
    await policy("id")
    change("ALTER TABLE records ADD COLUMN doubled INTEGER GENERATED ALWAYS AS (score * 2)")
    const sql = "SELECT doubled FROM records"
    for (const response of [await request("doubled"), await preview("doubled"), await preview("doubled", sql)]) {
        assert.ok([400, 403].includes(response.statusCode), response.body)
    }
    await policy("id", "doubled")
    assert.equal((await profile("doubled")).max, 1980)
    assert.equal((await preview("doubled")).statusCode, 200)
    assert.equal((await preview("doubled", sql)).statusCode, 200)
})

test("renamed restricted fields and tables require policy repair while the catalog stays available", async (t) => {
    const { request, policy, change, preview, describe } = await setup(t)
    await policy("status", "score")
    assert.equal((await preview("status")).statusCode, 200)
    async function denied(table: string, field: string) {
        assert.equal((await describe()).statusCode, 200)
        for (const result of [await request("status", undefined, table), await preview(field, undefined, table)]) {
            assert.equal(result.statusCode, 403, result.body)
        }
    }
    change("ALTER TABLE records RENAME COLUMN score TO rating")
    await denied("records", "rating")
    await policy("status", "rating")
    assert.equal((await request("status")).statusCode, 200)
    change("ALTER TABLE records RENAME TO entries")
    await denied("entries", "status")
})
