import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import { DatabaseLedger } from "../../server/actions/database-ledger.js"
import { MetadataStore } from "../../server/datasources/metadata-store.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { databasePreviewSchema, grantResultSchema } from "../../shared/schemas/database.js"
import { DATABASE_HISTORY_LIMIT, databaseHistorySchema } from "../../shared/schemas/database-history.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

async function setup(t: TestContext) {
    const fixture = await createFixture(t)
    const { app, login, createSqliteFile, createSource, storage } = fixture
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const datasourceId = await createSource(cookie, "private-source", createSqliteFile("private", ["private-before"]))
    const store = new WorkspaceStore(storage)
    const document = documentFor(datasourceId)
    const form = { standalone: "button", keyField: "id", operations: ["insert"], fields: [{ field: "name", input: "text" }] }
    const saved = store.create(workspaceDocumentSchema.parse({
        ...document, components: [{ ...document.components[0], form }],
    }))
    const workspace = { id: saved.id, revision: saved.revision }
    const post = (action: string, payload: object) => app.inject({
        method: "POST", url: "/api/database/" + action, headers, payload,
    })
    const table = { datasourceId, table: "records" }
    const grant = { operations: ["insert", "update"], columns: ["name"], maxRows: 1 }
    const snapshot = (await post("grant", table)).json().snapshot
    const authorized = await post("authorize", { ...table, grant, revision: null, confirmed: true, snapshot })
    const { revision } = grantResultSchema.parse(authorized.json())
    const revoke = () => post("authorize", { ...table, grant: null, revision, confirmed: true })
    const sql = "UPDATE records SET name='private-result' WHERE id=1"
    const prepare = async (payload: object = { sql }) => {
        const response = await post("prepare", { datasourceId, workspace, ...payload })
        assert.equal(response.statusCode, 200, response.body)
        const { executionId, token } = databasePreviewSchema.parse(response.json())
        return { executionId, token }
    }
    const url = "/api/workspaces/" + saved.id + "/database-history"
    const get = (target = url) => app.inject({ method: "GET", headers, url: target })
    const history = async () => {
        const response = await get()
        assert.equal(response.statusCode, 200, response.body)
        assert.equal(response.headers["cache-control"], "no-store")
        return databaseHistorySchema.parse(response.json())
    }
    return { ...fixture, get, history, headers, url, post, prepare, revoke, store, saved, workspace, datasourceId, sql }
}

test("workspace history follows SQL and form receipts without disclosing values or granting execution", async t => {
    const { app, login, url, post, prepare, history, get, sql, datasourceId, store, saved, storage } = await setup(t)
    assert.equal((await app.inject({ method: "GET", url })).statusCode, 401)
    assert.equal((await get(url + "?limit=1000")).statusCode, 400)
    assert.equal((await post("prepare", { datasourceId, sql })).statusCode, 200)
    assert.deepEqual(await history(), [])
    const sqlTicket = await prepare()
    const formTicket = await prepare({ componentId: "table", operation: "insert", keys: [], values: { name: "private-insert" } })
    const pending = await history()
    assert.deepEqual(pending.map(item => item.state), ["pending", "pending"])
    assert.equal((await post("execute", { ...pending[0], confirmed: true })).statusCode, 400)
    assert.equal((await post("execute", { ...sqlTicket, confirmed: true })).statusCode, 200)
    assert.equal((await post("cancel", formTicket)).statusCode, 200)
    const rows = await history()
    assert.deepEqual(rows.map(({ createdAt, updatedAt, ...entry }) => {
        assert.ok(createdAt > 0 && updatedAt >= createdAt)
        return entry
    }), [
        { executionId: formTicket.executionId, operation: "insert", kind: "form", state: "cancelled", count: 1 },
        { executionId: sqlTicket.executionId, operation: "update", kind: "sql", state: "succeeded", count: 1 },
    ])
    assert.deepEqual(new DatabaseLedger(storage).history(saved.id, () => true), rows)
    const other = store.create(saved.document)
    assert.deepEqual((await get(url.replace(saved.id, other.id))).json(), [])
    const another = await login()
    const secondDevice = await app.inject({ method: "GET", url, headers: { ...WRITE_HEADERS, cookie: another } })
    assert.deepEqual(secondDevice.json(), rows)
    assert.equal((await app.inject({
        method: "POST", url: "/api/database/execute", headers: { ...WRITE_HEADERS, cookie: another },
        payload: { executionId: sqlTicket.executionId, token: randomUUID(), confirmed: true },
    })).statusCode, 404)
})

test("history rejects unrelated sources and disappears on recycling, unbinding or revoked grants", async t => {
    const { app, post, headers, get, history, prepare, revoke, saved, storage, store, createSource, createSqliteFile, sql, datasourceId } = await setup(t)
    const otherId = await createSource(headers.cookie, "other-source", createSqliteFile("other", []))
    const other = store.create(workspaceDocumentSchema.parse(documentFor(otherId)))
    const unrelated = await post("prepare", { datasourceId, sql, workspace: { id: other.id, revision: other.revision } })
    assert.equal(unrelated.statusCode, 403)
    await prepare()
    const manage = (action: string, organizationRevision: number) => app.inject({
        method: "POST", url: "/api/workspaces/" + saved.id + "/manage", headers,
        payload: { action, organizationRevision, revision: saved.revision + organizationRevision },
    })
    assert.equal((await manage("trash", 0)).statusCode, 200)
    assert.equal((await get()).statusCode, 404)
    assert.equal((await manage("restore", 1)).statusCode, 200)
    assert.equal((await history()).length, 1)
    const altered = store.update(saved.id, 3, other.document)
    assert.deepEqual(await history(), [])
    const rebound = store.update(saved.id, altered.revision, saved.document)
    assert.equal((await history()).length, 1)
    assert.equal((await revoke()).statusCode, 200)
    assert.deepEqual(await history(), [])
    store.remove(saved.id, rebound.revision)
    assert.equal(storage.db.prepare("SELECT COUNT(*) FROM database_workspace_history").pluck().get(), 0)
})

test("ledger history is bounded, expires pending receipts and respects current metadata", async t => {
    const { history, storage, workspace, datasourceId, sql } = await setup(t)
    const ledger = new DatabaseLedger(storage)
    const metadata = new MetadataStore(storage)
    const current = metadata.read(datasourceId)
    const ids = Array.from({ length: DATABASE_HISTORY_LIMIT + 3 }, () => ledger.issue({
        input: { datasourceId, sql, workspace }, table: "records", operation: "update", stamp: "", digest: "", count: 1, highRisk: false,
    }, "unit", () => {}, current.revision).executionId)
    storage.db.prepare("UPDATE database_approvals SET expires=created WHERE id=?").run(ids.at(-1))
    const rows = await history()
    assert.deepEqual(rows.map(row => row.executionId), ids.reverse().slice(0, DATABASE_HISTORY_LIMIT))
    assert.equal(rows[0]?.state, "expired")
    metadata.save(datasourceId, current)
    assert.deepEqual(await history(), [])
})
