import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { createStorage } from "../../server/storage.js"
import { storagePaths } from "../../server/storage-paths.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"

function isolatedStorage(t: TestContext, seed?: (db: Database.Database) => void) {
    const directory = mkdtempSync(join(tmpdir(), "shuriva-references-"))
    const { dbPath, keyPath } = storagePaths(directory)
    const connections: Database.Database[] = []
    t.after(() => {
        for (const db of connections) if (db.open) db.close()
        rmSync(directory, { recursive: true, force: true })
    })
    if (seed) {
        writeFileSync(keyPath, randomBytes(32))
        const legacy = new Database(dbPath)
        connections.push(legacy)
        legacy.exec("CREATE TABLE workspaces (id TEXT PRIMARY KEY, document TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL)")
        seed(legacy)
        legacy.close()
    }
    function open() {
        const storage = createStorage(directory)
        const { db } = storage
        connections.push(db)
        return { db, store: new WorkspaceStore(storage) }
    }
    return { ...open(), open }
}

function documentFor(datasourceId: string, alias?: string) {
    return workspaceDocumentSchema.parse({
        version: 2,
        title: "Orders",
        queries: [{
            id: "q", datasourceId, table: "orders", fields: alias ? ["id", alias] : ["id"],
            lookup: alias ? { relationId: randomUUID(), fields: [{ field: "name", as: alias }] } : undefined,
        }],
        components: [{ type: "table", id: "t", queryId: "q", title: "Orders" }],
    })
}

test("migration indexes historical workspaces in batches and preserves unreadable documents", (t) => {
    const source = randomUUID()
    const legacy = JSON.stringify(documentFor(source))
    const damaged = JSON.stringify({ ...documentFor(source), version: 1 })
    const { db, store, open } = isolatedStorage(t, (old) => {
        const insert = old.prepare("INSERT INTO workspaces VALUES (?, ?, 1, 'legacy')")
        insert.run("broken", damaged)
        for (let n = 0; n < 35; n++) insert.run(String(n), legacy)
    })
    assert.equal(db.prepare("SELECT count(*) FROM workspace_references").pluck().get(), 35)
    assert.equal(db.prepare("SELECT document FROM workspaces WHERE id='broken'").pluck().get(), damaged)
    assert.throws(() => store.usesDatasource(randomUUID()), { reason: "workspace_document_unavailable" })
    assert.throws(() => store.lookupAliases(source), { reason: "workspace_document_unavailable" })
    db.prepare("UPDATE workspaces SET document=? WHERE id='broken'").run(JSON.stringify(documentFor(source, "customer")))
    assert.deepEqual(store.lookupAliases(source), [{ tableName: "orders", alias: "customer" }])
    db.close()
    const reopened = open()
    assert.equal(reopened.store.usesDatasource(source), true)
    assert.equal(reopened.db.prepare("SELECT count(*) FROM workspace_references").pluck().get(), 36)
    const plan = reopened.db.prepare("EXPLAIN QUERY PLAN SELECT alias FROM workspace_references WHERE datasource_id = ?").all(source)
    assert.match(JSON.stringify(plan), /SEARCH .*workspace_references_by_source/)
})

test("direct imports invalidate references even without a revision bump and invalid restores fail closed", (t) => {
    const a = randomUUID()
    const b = randomUUID()
    const { db, store } = isolatedStorage(t)
    db.prepare("INSERT INTO workspaces VALUES ('restored', ?, 1, 'legacy')").run(JSON.stringify(documentFor(a, "customer")))
    assert.equal(store.usesDatasource(a), true)
    const replace = db.prepare("UPDATE workspaces SET document=? WHERE id='restored'")
    for (const invalid of ["{", JSON.stringify({ ...documentFor(b), queries: [] })]) {
        replace.run(invalid)
        assert.throws(() => store.usesDatasource(b), { reason: "workspace_document_unavailable" })
        assert.throws(() => store.lookupAliases(a), { reason: "workspace_document_unavailable" })
    }
    replace.run(JSON.stringify(documentFor(b)))
    assert.equal(store.usesDatasource(a), false)
    assert.deepEqual(store.lookupAliases(a), [])
    assert.equal(store.usesDatasource(b), true)
    store.remove("restored", 1)
    assert.equal(store.usesDatasource(b), false)
})

test("document, summary and references change atomically under concurrent writers and rollback", (t) => {
    const a = randomUUID()
    const b = randomUUID()
    const { db, store, open } = isolatedStorage(t)
    const other = open()
    other.db.pragma("busy_timeout = 0")
    const saved = store.create(documentFor(a, "customer"))
    assert.equal(db.prepare("SELECT count(*) FROM pending_workspace_references").pluck().get(), 0)
    store.write(() => {
        assert.equal(store.usesDatasource(b), false)
        assert.throws(() => other.store.update(saved.id, 1, documentFor(b)), { code: "SQLITE_BUSY" })
    })
    db.exec("CREATE TRIGGER fail_index BEFORE INSERT ON workspace_references BEGIN SELECT RAISE(ABORT, 'index failure'); END")
    assert.throws(() => store.update(saved.id, 1, documentFor(b)), /index failure/)
    assert.equal(store.revision(saved.id), 1)
    assert.deepEqual(store.summaries()[0]?.datasourceIds, [a])
    assert.deepEqual(store.lookupAliases(a), [{ tableName: "orders", alias: "customer" }])
    assert.equal(store.usesDatasource(b), false)
    db.exec("DROP TRIGGER fail_index")
    other.store.update(saved.id, 1, documentFor(b))
    assert.throws(() => store.update(saved.id, 1, documentFor(a)), { reason: "workspace_revision_conflict" })
    assert.equal(store.usesDatasource(a), false)
    assert.equal(store.usesDatasource(b), true)
    store.remove(saved.id, 2)
    assert.equal(other.store.usesDatasource(b), false)
})
