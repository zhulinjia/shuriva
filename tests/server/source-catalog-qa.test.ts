import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { MAX_TABLES } from "../../server/datasources/metadata.js"
import { datasourceSchemaResponse } from "../../shared/schemas/datasource-metadata.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

async function setup(t: TestContext, initial = "") {
    const { app, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const path = createSqliteFile("ok", ["private-row"])
    function change(sql: string) {
        const db = new Database(path)
        try {
            db.transaction(() => db.exec(sql))()
        } finally { db.close() }
    }
    if (initial) change(initial)
    async function connect(name: string) {
        const url = "/api/datasources/" + await createSource(cookie, name, path)
        async function schema() {
            const response = await app.inject({ method: "GET", url: url + "/schema", headers })
            assert.equal(response.statusCode, 200, response.body)
            assert.doesNotMatch(response.body, /private-row|private-default/)
            const { catalog, tables } = datasourceSchemaResponse.parse(response.json())
            assert.ok(catalog)
            assert.match(catalog.version, /^[a-f0-9]{64}$/)
            return { catalog, tables }
        }
        const accept = (version: string, auth: Record<string, string> = headers) =>
            app.inject({ method: "POST", url: url + "/catalog", headers: auth, payload: { version } })
        return { schema, accept }
    }
    return { change, connect, ...await connect("first") }
}

function unchanged(version: string) {
    return { version, baseline: version, complete: true, added: [], removed: [], changed: [] }
}

test("catalog exposes column facts without default literals or row-dependent versions", async (t) => {
    const { change, schema } = await setup(t, `
        CREATE TABLE customers (
            code TEXT UNIQUE, name TEXT DEFAULT 'private-default', lower_name TEXT GENERATED ALWAYS AS (lower(name)),
            zone TEXT, queue INTEGER, UNIQUE(zone, queue)
        );
        CREATE INDEX by_name ON customers(name);
        CREATE UNIQUE INDEX local_queue ON customers(queue) WHERE zone='a';
    `)
    const { catalog, tables } = await schema()
    assert.deepEqual(catalog, unchanged(catalog.version))
    const customers = tables.find(table => table.name === "customers")
    assert.ok(customers)
    const field = (name: string) => customers.columns.find(column => column.name === name)
    assert.equal(field("name")?.hasDefault, true)
    assert.equal(field("name")?.indexed, true)
    assert.equal(field("lower_name")?.generated, true)
    assert.equal(field("code")?.unique, true)
    for (const name of ["zone", "queue"]) assert.notEqual(field(name)?.unique, true)
    change("INSERT INTO customers(code) VALUES ('private-row')")
    assert.deepEqual((await schema()).catalog, catalog)
})

test("catalog tracks index and table drift, rejects stale acknowledgements and scopes baselines per source", async (t) => {
    const { change, schema, accept, connect } = await setup(t, "CREATE TABLE past (id INTEGER)")
    const second = await connect("second")
    const initial = (await schema()).catalog
    change("CREATE INDEX by_status ON records(status)")
    const indexOnly = (await schema()).catalog
    assert.notEqual(indexOnly.version, initial.version)
    assert.deepEqual(indexOnly.changed, ["records"])
    change("DROP TABLE past; CREATE TABLE current (id INTEGER)")
    const stale = await accept(indexOnly.version)
    assert.equal(stale.statusCode, 409, stale.body)
    const { catalog } = await schema()
    assert.deepEqual(catalog, {
        baseline: initial.version, version: catalog.version, complete: true, added: ["current"], removed: ["past"], changed: ["records"],
    })
    const unauthorized = await accept(catalog.version, WRITE_HEADERS)
    assert.equal(unauthorized.statusCode, 401, unauthorized.body)
    assert.deepEqual((await schema()).catalog, catalog)
    const accepted = await accept(catalog.version)
    assert.equal(accepted.statusCode, 200, accepted.body)
    assert.deepEqual(accepted.json(), unchanged(catalog.version))
    assert.deepEqual((await schema()).catalog, unchanged(catalog.version))
    assert.deepEqual((await second.schema()).catalog.removed, ["past"])
})

test("truncated catalog cannot overwrite a complete baseline", async (t) => {
    const { schema, accept, change } = await setup(t)
    const baseline = (await schema()).catalog.version
    change(Array.from({ length: MAX_TABLES }, (_, i) => `CREATE TABLE item_${i} (id INTEGER);`).join(""))
    const { catalog } = await schema()
    assert.equal(catalog.complete, false)
    assert.deepEqual(catalog.removed, [])
    const rejected = await accept(catalog.version)
    assert.ok([400, 409].includes(rejected.statusCode), rejected.body)
    assert.equal((await schema()).catalog.baseline, baseline)
})
