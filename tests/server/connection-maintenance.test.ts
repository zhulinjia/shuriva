import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { SourceAccess } from "../../server/datasources/adapters/source-access.js"
import { DatasourceCatalog } from "../../server/datasources/catalog.js"
import type { Datasource } from "../../server/datasources/contracts.js"
import { MetadataStore } from "../../server/datasources/metadata-store.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { connectionCheckSchema, connectionDetailsSchema } from "../../shared/schemas/datasource-maintenance.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { createFixture, documentFor, tablePreview, WRITE_HEADERS } from "./fixture.js"

async function setup(t: TestContext) {
    const { app, login, createSource, createSqliteFile, storage } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const id = await createSource(cookie, "initial", createSqliteFile("current", ["first"]))
    const url = "/api/datasources/" + id + "/connection"
    const request = (method: "GET" | "POST" | "PUT", payload?: object) => app.inject({ method, headers, url, payload })
    const read = async () => connectionDetailsSchema.parse((await request("GET")).json())
    const initial = await read()
    const path = createSqliteFile("candidate", ["second"])
    const update = { revision: initial.revision, connection: { ...initial.connection, name: "changed", config: { path } } }
    const testTarget = async () => {
        const check = connectionCheckSchema.parse((await request("POST", update)).json())
        assert.ok(check.impact && check.canSave)
        const payload = { ...update, confirmTarget: true, impactRevision: check.impact.revision }
        return { payload, impacted: check.impact.workspaces }
    }
    return { app, id, url, headers, initial, update, read, request, storage, testTarget }
}

test("connection checks are isolated, moving a binding requires confirmation and invalidates write grants", async t => {
    const { app, id, url, headers, initial, update, read, request } = await setup(t)
    assert.equal((await app.inject({ method: "GET", url })).statusCode, 401)
    assert.equal((await request("GET")).headers["cache-control"], "no-store")
    const post = (url: string, payload: object) => app.inject({ method: "POST", headers, url, payload })
    const table = { datasourceId: id, table: "records" }
    const current = async () => (await post("/api/database/grant", table)).json()
    const grant = { operations: ["update"], columns: ["name"], maxRows: 1 }
    const authorized = await post("/api/database/authorize", {
        ...table, grant, revision: null, confirmed: true, snapshot: (await current()).snapshot,
    })
    assert.equal(authorized.statusCode, 200, authorized.body)
    const check = connectionCheckSchema.parse((await request("POST", update)).json())
    assert.ok(check.canSave && check.complete)
    assert.equal((await request("PUT", update)).statusCode, 409)
    assert.deepEqual(await read(), initial)
    assert.equal((await current()).status, "active")
    assert.equal((await request("PUT", { ...update, confirmTarget: true })).statusCode, 409)
    assert.equal((await request("PUT", { ...update, confirmTarget: true, impactRevision: initial.impact?.revision })).statusCode, 409)
    const saved = await request("PUT", { ...update, confirmTarget: true, impactRevision: check.impact?.revision })
    assert.equal(saved.statusCode, 200, saved.body)
    const revision = initial.revision + 1
    assert.equal(saved.json().revision, revision)
    assert.equal((await current()).status, "stale")
    const result = await post("/api/workspaces/preview", tablePreview(documentFor(id).queries[0]!))
    assert.equal(result.statusCode, 200, result.body)
    assert.match(result.body, /second/)
    assert.equal((await request("PUT", { revision: initial.revision, connection: initial.connection })).statusCode, 409)
    const refreshed = await read()
    assert.deepEqual(refreshed.connection, update.connection)
    assert.equal(refreshed.revision, revision)
    assert.equal((await request("PUT", { ...update, revision })).json().revision, revision)
})

test("target confirmation is bound to fresh references, including trash and changes during pool release", async t => {
    const { initial, testTarget, request, read, storage, id, update } = await setup(t)
    const store = new WorkspaceStore(storage)
    const document = workspaceDocumentSchema.parse(documentFor(id))
    const stale = await testTarget()
    assert.deepEqual(stale.impacted, [])
    const linked = store.create(document)
    store.create({ ...document, queries: [{ ...document.queries[0]!, datasourceId: randomUUID() }] })
    const conflict = async (payload: object) => {
        const response = await request("PUT", payload)
        assert.equal(response.statusCode, 409, response.body)
        assert.equal(response.json().code, "connection_impact_changed")
        assert.deepEqual((await read()).connection, initial.connection)
    }
    await conflict(stale.payload)
    const active = await testTarget()
    assert.deepEqual(active.impacted, [{ id: linked.id, revision: 1, title: document.title }])
    store.write(() => store.manage(linked.id, { action: "trash", revision: 1, organizationRevision: 0 }))
    await conflict(active.payload)
    const trashed = await testTarget()
    assert.deepEqual(trashed.impacted, (await read()).impact?.workspaces)
    assert.equal(trashed.impacted[0]?.revision, 2)
    assert.ok(trashed.impacted[0]?.trashedAt)
    const release = SourceAccess.prototype.release
    const intercept = t.mock.method(SourceAccess.prototype, "release", async function (this: SourceAccess, releasing: string) {
        await release.call(this, releasing)
        if (releasing === id) store.create({ ...document, title: "新增" })
    })
    await conflict(trashed.payload)
    intercept.mock.restore()
    const latest = await testTarget()
    assert.deepEqual(latest.impacted.map(w => w.title), ["新增", document.title])
    assert.equal((await request("PUT", latest.payload)).statusCode, 200)
    assert.deepEqual((await read()).connection, update.connection)
})

test("unreadable or structurally different targets never replace the registered connection", async t => {
    const { request, initial, read, update } = await setup(t)
    const db = new Database(update.connection.config.path)
    try { db.exec("ALTER TABLE records ADD COLUMN extra TEXT") } finally { db.close() }
    const checked = connectionCheckSchema.parse((await request("POST", update)).json())
    assert.deepEqual(checked.changed, ["records"])
    assert.equal(checked.canSave, false)
    assert.equal((await request("PUT", { ...update, confirmTarget: true })).statusCode, 409)
    update.connection.config.path += ".absent"
    assert.equal((await request("PUT", { ...update, confirmTarget: true })).statusCode, 400)
    assert.deepEqual(await read(), initial)
})

test("an unreadable workspace blocks a target switch without blocking ordinary connection maintenance", async t => {
    const { id, initial, request, read, testTarget, update, storage } = await setup(t)
    const { payload } = await testTarget()
    const linked = new WorkspaceStore(storage).create(workspaceDocumentSchema.parse(documentFor(id)))
    storage.db.prepare("UPDATE workspaces SET document='{}' WHERE id=?").run(linked.id)
    assert.equal((await read()).impact, null)
    const check = connectionCheckSchema.parse((await request("POST", update)).json())
    assert.equal(check.impact, null)
    assert.equal(check.canSave, false)
    assert.equal((await request("PUT", payload)).json().code, "connection_impact_changed")
    const connection = { ...initial.connection, name: "renamed" }
    assert.equal((await request("PUT", { revision: initial.revision, connection })).statusCode, 200)
    assert.deepEqual((await read()).connection, connection)
})

test("a permission change during verification blocks the commit and an older in-flight schema cannot be returned", async t => {
    const { app, headers, id, read, request, update, initial, storage } = await setup(t)
    const metadata = new MetadataStore(storage)
    const describe = SourceAccess.prototype.describe
    const intercept = t.mock.method(SourceAccess.prototype, "describe", async function (this: SourceAccess, source: Datasource) {
        const schema = await describe.call(this, source)
        metadata.save(id, metadata.read(id))
        return schema
    })
    assert.equal((await request("PUT", { ...update, confirmTarget: true })).statusCode, 409)
    assert.deepEqual((await read()).connection, initial.connection)
    const schema = await app.inject({ method: "GET", headers, url: "/api/datasources/" + id + "/schema" })
    assert.equal(schema.statusCode, 409)
    assert.equal(intercept.mock.callCount(), 2)
})

test("credentials never leave the server or cross targets and temporary pools are released on failure", async t => {
    const { app, login, storage } = await createFixture(t)
    const headers = { ...WRITE_HEADERS, cookie: await login() }
    const id = randomUUID()
    const url = "/api/datasources/" + id + "/connection"
    const catalog = new DatasourceCatalog(storage)
    const config = { host: "localhost", database: "test", port: 5432, user: "reader", schema: "public", ssl: true }
    const connection = { engine: "postgresql" as const, name: "test", config }
    catalog.insert({ id, ...connection, config: { ...config, password: "private-original" } })
    const details = await app.inject({ method: "GET", headers, url })
    const result = connectionDetailsSchema.parse(details.json())
    assert.deepEqual(result.connection, connection)
    assert.deepEqual(result.impact?.workspaces, [])
    assert.equal(result.revision, 0)
    const checked: string[] = []
    const release = t.mock.method(SourceAccess.prototype, "release")
    t.mock.method(SourceAccess.prototype, "describe", async (source: Datasource) => {
        assert.notEqual(source.id, id)
        if (source.engine !== "postgresql") throw new Error("unexpected engine")
        checked.push(source.id)
        if (source.config.password !== "private-original") throw new Error("private-driver-error")
        return { tables: [], warnings: [] }
    })
    const testConfig = (changes: object) => app.inject({ method: "POST", headers, url, payload: {
        revision: 0, connection: { ...connection, config: { ...config, ...changes } },
    } })
    for (const change of [{ host: "new" }, { port: 5440 }, { database: "new" }, { schema: "other" }, { ssl: false }, { user: "new" }]) {
        assert.equal((await testConfig(change)).statusCode, 400)
    }
    assert.equal(checked.length, 0)
    const valid = await testConfig({})
    assert.equal(valid.statusCode, 200, valid.body)
    const failed = await testConfig({ password: "private-candidate" })
    assert.equal(failed.statusCode, 400)
    assert.doesNotMatch(valid.body + failed.body, /private-/)
    assert.equal(new Set(checked).size, 2)
    assert.deepEqual(release.mock.calls.map(call => call.arguments[0]), checked)
})
