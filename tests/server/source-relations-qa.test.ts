import { nativeQuery, readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { datasourceSchemaResponse } from "../../shared/schemas/datasource-metadata.js"
import type { TableAccess } from "../../shared/schemas/source-access.js"
import { relationCheckSchema } from "../../shared/schemas/source-insights.js"
import { createFixture, tablePreview, WRITE_HEADERS } from "./fixture.js"

const fromOrders = { fromTable: "orders", toTable: "users", mappings: [{ from: "user_id", to: "id" }] }
const fromInvoices = { fromTable: "invoices", toTable: "users", mappings: [{ from: "userId", to: "id" }] }
const orders = { name: "orders", columns: ["id", "user_id"].map(readableField) }
const users = { name: "users", columns: ["id", "nickname"].map(readableField) }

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
        CREATE TABLE users (id INTEGER PRIMARY KEY, tenant TEXT COLLATE NOCASE, nickname TEXT);
        CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, tenant TEXT COLLATE NOCASE);
        CREATE TABLE invoices (userId INTEGER);
        CREATE TABLE incompatible (user_id TEXT);
        CREATE TABLE existing (user_id INTEGER REFERENCES users(id));
        CREATE TABLE teams (id INTEGER, region INTEGER, PRIMARY KEY(id, region));
        CREATE TABLE staff (team_id INTEGER);
        INSERT INTO users VALUES (7512345, 'east', 'private-user'), (7512346, 'EAST', 'private-other');
        INSERT INTO orders(user_id, tenant) VALUES
            (7512345, 'east'), (7512345, 'east'), (7512346, 'east'),
            (7512347, 'east'), (NULL, 'east'), (7512345, 'EAST');
    `)
    const datasourceId = await createSource(cookie, "test", path)
    const url = "/api/datasources/" + datasourceId
    const relationId = randomUUID()
    let revision = (await schema()).preferences.revision
    async function save(tables: TableAccess[], confirm = false) {
        const relations = confirm ? [{ ...fromOrders, id: relationId, description: "orders to users" }] : []
        const response = await app.inject({
            method: "PUT", url: url + "/metadata", headers,
            payload: { ...emptyDatasourcePreferences(), revision, access: { version: 3, tables }, relations },
        })
        assert.equal(response.statusCode, 200, response.body)
        assert.equal(response.json().revision, ++revision)
        return relations
    }
    async function schema() {
        const result = await app.inject({ method: "GET", url: url + "/schema", headers })
        assert.equal(result.statusCode, 200, result.body)
        return datasourceSchemaResponse.parse(result.json())
    }
    async function validate(payload: object = fromOrders, auth: Record<string, string> = headers) {
        const result = await app.inject({ method: "POST", url: url + "/validate-relation", headers: auth, payload })
        assert.doesNotMatch(result.body, /751234[567]|private-user|private-other/)
        return result
    }
    const lookup = () => app.inject({
        method: "POST", url: "/api/workspaces/preview", headers,
        payload: tablePreview(nativeQuery(datasourceId, "SELECT o.id, u.nickname AS joined_name FROM orders o LEFT JOIN users u ON o.user_id = u.id",
            "orders", ["id", "joined_name"])),
    })
    return { save, schema, validate, change, lookup }
}

test("relation suggestions use compatible single keys, omit known mappings and require explicit confirmation", async (t) => {
    const { schema, save, validate, lookup } = await setup(t)
    const initial = await schema()
    assert.deepEqual(initial.suggestions?.map(item => item.fromTable).sort(), ["invoices", "orders"])
    assert.deepEqual(initial.suggestions?.find(item => item.fromTable === "orders"), fromOrders)
    assert.deepEqual(initial.suggestions?.find(item => item.fromTable === "invoices"), fromInvoices)
    await save([orders, users])
    const result = await validate()
    assert.equal(result.statusCode, 200, result.body)
    assert.deepEqual(result.json(), { sampled: 6, matched: 4, unmatched: 1, nulls: 1 })
    const checked = await schema()
    assert.equal(checked.preferences.revision, initial.preferences.revision + 1)
    assert.deepEqual(checked.preferences.relations, [])
    assert.ok([400, 403].includes((await lookup()).statusCode))
    const confirmed = await save([orders, users], true)
    const final = await schema()
    assert.deepEqual(final.preferences.relations, confirmed)
    assert.deepEqual(final.suggestions, [])
    const joined = await lookup()
    assert.equal(joined.statusCode, 200, joined.body)
    assert.match(joined.body, /private-user/)
    assert.match(joined.body, /private-other/)
})

test("relation checks require access on both sides of a mapping", async (t) => {
    const { save, validate } = await setup(t)
    async function rejected(payload?: object) {
        const result = await validate(payload)
        assert.ok([400, 403].includes(result.statusCode), result.body)
    }
    for (const rules of [
        [], [orders], [users],
        [{ ...orders, columns: [readableField("id")] }, users],
        [orders, { ...users, columns: [readableField("nickname")] }],
    ]) {
        await save(rules)
        await rejected()
    }
    await save([orders, users])
    assert.equal((await validate(fromOrders, WRITE_HEADERS)).statusCode, 401)
    await rejected({ ...fromOrders, mappings: [{ from: "user_id", to: "nickname" }] })
    await rejected({ ...fromOrders, toDatasourceId: randomUUID() })
})

test("readable relation keys are eligible regardless of names and AI value permissions", async (t) => {
    const { schema, change, save } = await setup(t)
    change("CREATE TABLE emails (id INTEGER PRIMARY KEY); CREATE TABLE messages (email_id INTEGER)")
    const email = { name: "emails", columns: [readableField("id")] }
    const message = { name: "messages", columns: [readableField("email_id")] }
    await save([email, message])
    assert.deepEqual((await schema()).suggestions, [
        { fromTable: "messages", toTable: "emails", mappings: [{ from: "email_id", to: "id" }] },
    ])
    await save([email])
    assert.deepEqual((await schema()).suggestions, [])
})

test("relation validation bounds the sample and preserves all sampled outcomes", async (t) => {
    const { validate, save, change } = await setup(t)
    change(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<250)
        INSERT INTO orders(user_id, tenant) SELECT 7512345, 'east' FROM n`)
    await save([orders, users])
    const result = await validate()
    assert.equal(result.statusCode, 200, result.body)
    const { sampled, matched, unmatched, nulls } = relationCheckSchema.parse(result.json())
    assert.equal(sampled, 200)
    assert.equal(matched + unmatched + nulls, sampled)
})
