import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { DatabaseLedger } from "../../server/actions/database-ledger.js"
import { CreateOperations } from "../../server/create-operation.js"
import { SecretCodec } from "../../server/secrets.js"
import { createStorage } from "../../server/storage.js"
import { storageVersion } from "../../server/storage-format.js"
import { snapshotFilename, storagePaths } from "../../server/storage-paths.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { WorkspaceHistory } from "../../server/workspaces/history.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

function emptyDirectory(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "shuriva-migration-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    return dir
}

function archive(t: TestContext) {
    const dir = emptyDirectory(t)
    const key = randomBytes(32)
    writeFileSync(join(dir, "master.key"), key)
    const path = join(dir, "shuriva.sqlite")
    return { dir, path, codec: new SecretCodec(key) }
}

test("a new instance initializes once and reopens with the original key", t => {
    const dir = join(emptyDirectory(t), "new")
    const storage = createStorage(dir)
    let sealed: string
    try {
        assert.equal(storage.db.pragma("user_version", { simple: true }), storageVersion)
        sealed = storage.seal("first boot")
    } finally { storage.close() }
    const reopened = createStorage(dir)
    try { assert.equal(reopened.open(sealed), "first boot") } finally { reopened.close() }
})

test("version 11 adds dialogue storage without changing live login sessions", t => {
    const dir = emptyDirectory(t)
    const first = createStorage(dir)
    const expires = Date.now() + 60_000
    try {
        first.db.exec("DROP TABLE assistant_dialogue_snapshots; PRAGMA user_version=11")
        first.db.prepare("INSERT INTO sessions VALUES ('current', ?)").run(expires)
    } finally { first.close() }
    const storage = createStorage(dir)
    try {
        assert.equal(storage.db.pragma("user_version", { simple: true }), storageVersion)
        assert.equal(storage.db.prepare("SELECT expires_at FROM sessions WHERE token_hash='current'").pluck().get(), expires)
        assert.equal(storage.db.prepare("SELECT count(*) FROM assistant_dialogue_snapshots").pluck().get(), 0)
    } finally { storage.close() }
})

test("a surviving key cannot initialize a missing or empty database", t => {
    const { dir, path } = archive(t)
    assert.throws(() => createStorage(dir).close(), /database is missing/)
    assert.deepEqual(readdirSync(dir), ["master.key"])
    const db = new Database(path)
    try { db.exec("VACUUM") } finally { db.close() }
    const before = readFileSync(path)
    assert.ok(before.length)
    assert.throws(() => createStorage(dir).close(), /database is incomplete/)
    assert.deepEqual(readFileSync(path), before)
})

test("a surviving SQLite journal cannot initialize another instance", t => {
    const other = emptyDirectory(t)
    writeFileSync(storagePaths(other).dbPath + "-wal", "outstanding")
    assert.throws(() => createStorage(other).close(), /Master key is missing/)
    assert.deepEqual(readdirSync(other), ["shuriva.sqlite-wal"])
})

for (const state of ["database missing", "key missing", "both missing", "zero bytes", "empty schema", "missing catalog"]) {
    test("incomplete storage leaves snapshots and instance files untouched: " + state, t => {
        const dir = emptyDirectory(t)
        const { snapshotsDir, dbPath, keyPath } = storagePaths(dir)
        mkdirSync(snapshotsDir)
        const snapshot = join(snapshotsDir, snapshotFilename(randomUUID()))
        writeFileSync(snapshot, "preserve this snapshot")
        if (state !== "both missing" && state !== "key missing") writeFileSync(keyPath, randomBytes(32))
        if (state === "zero bytes") writeFileSync(dbPath, "")
        if (state === "empty schema" || state === "missing catalog" || state === "key missing") {
            const db = new Database(dbPath)
            try {
                db.exec(state === "empty schema" ? "VACUUM" :
                    "CREATE TABLE workspaces(id TEXT PRIMARY KEY, document TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL)")
            } finally { db.close() }
        }
        const contents = () => readdirSync(dir).sort().map(name => name === "file-sources"
            ? [name, readdirSync(snapshotsDir), readFileSync(snapshot)] : [name, readFileSync(join(dir, name))])
        const before = contents()
        assert.throws(() => createStorage(dir).close(), /refusing to open/)
        assert.deepEqual(contents(), before)
    })
}

test("unversioned instances compact old responses and preserve legitimate replays across restarts", (t) => {
    const { dir, path, codec } = archive(t)
    const db = new Database(path)
    const document = workspaceDocumentSchema.parse(documentFor(randomUUID()))
    const saved = { id: randomUUID(), revision: 1, updatedAt: new Date().toISOString(), document }
    const key = randomUUID()
    const gone = randomUUID()
    try {
        db.exec(`
            CREATE TABLE workspaces(id TEXT PRIMARY KEY, document TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL);
            CREATE TABLE create_receipts(kind TEXT NOT NULL, operation_key TEXT NOT NULL, fingerprint TEXT NOT NULL, response TEXT NOT NULL,
                PRIMARY KEY(kind, operation_key));`)
        db.prepare("INSERT INTO workspaces VALUES(?, ?, 1, ?)").run(saved.id, JSON.stringify(document), saved.updatedAt)
        const add = db.prepare("INSERT INTO create_receipts VALUES ('workspace', ?, ?, ?)")
        const fingerprint = codec.fingerprint(JSON.stringify(document))
        add.run(key, fingerprint, JSON.stringify(saved))
        add.run(gone, fingerprint, JSON.stringify({ ...saved, id: randomUUID() }))
    } finally { db.close() }
    for (let iteration = 0; iteration < 2; iteration++) {
        const storage = createStorage(dir)
        try {
            assert.equal(storage.db.pragma("user_version", { simple: true }), storageVersion)
            const operations = new CreateOperations(storage)
            assert.deepEqual(operations.begin("workspace", key, document).replay(), saved)
            assert.throws(() => operations.begin("workspace", gone, document).replay(), { reason: "creation_removed" })
            assert.equal(storage.db.prepare("SELECT 1 FROM create_receipts WHERE response LIKE '%Records%'").get(), undefined)
        } finally { storage.close() }
    }
})

test("v7 instances install the API dispatch ledger without touching existing workspace rows", t => {
    const dir = emptyDirectory(t)
    const id = randomUUID()
    const original = createStorage(dir)
    const document = JSON.stringify(documentFor(randomUUID()))
    try {
        original.db.exec("DROP TABLE api_dispatch; PRAGMA user_version = 7;")
        original.db.prepare("INSERT INTO workspaces VALUES(?, ?, 2, ?)").run(id, document, new Date().toISOString())
    } finally { original.close() }
    const storage = createStorage(dir)
    try {
        assert.equal(storage.db.pragma("user_version", { simple: true }), storageVersion)
        assert.deepEqual(storage.db.prepare("SELECT document, revision FROM workspaces WHERE id=?").get(id),
            { document, revision: 2 })
        assert.equal(storage.db.prepare("SELECT 1 FROM api_dispatch").get(), undefined)
    } finally { storage.close() }
})

test("v9 installs the directory without rewriting workspaces and preserves trash across restarts", t => {
    const dir = emptyDirectory(t)
    const original = createStorage(dir)
    const document = workspaceDocumentSchema.parse(documentFor(randomUUID()))
    const saved = new WorkspaceStore(original).create(document)
    try {
        original.db.exec("DROP TABLE workspace_organization; PRAGMA user_version = 9;")
    } finally { original.close() }
    const migrated = createStorage(dir)
    try {
        const store = new WorkspaceStore(migrated)
        const [row] = store.summaries()
        assert.equal(row?.favorite, false)
        assert.equal(row?.organizationRevision, 0)
        assert.deepEqual(store.requireWorkspace(saved.id).document, document)
        store.write(() => store.manage(saved.id, { revision: 1, organizationRevision: 0, action: "trash" }))
    } finally { migrated.close() }
    const reopened = createStorage(dir)
    try {
        const store = new WorkspaceStore(reopened)
        assert.deepEqual(store.summaries(), [])
        assert.equal(store.summaries(true)[0]?.revision, 2)
        store.write(() => store.manage(saved.id, { revision: 2, organizationRevision: 1, action: "restore" }))
        assert.deepEqual(store.requireWorkspace(saved.id).document, document)
    } finally { reopened.close() }
})

test("the executor table is upgraded once without guessing an active receipt owner", t => {
    const dir = emptyDirectory(t)
    const original = createStorage(dir)
    try {
        new DatabaseLedger(original).recover()
        original.db.exec(`
            ALTER TABLE database_executors DROP COLUMN instance;
            INSERT INTO database_approvals(id,actor,secret,source,operation,target,signature,count,state,created,expires,updated)
                VALUES ('job','a','b','source','insert','target','signature',1,'executing',0,0,0);
            INSERT INTO database_executors(approval,pid) VALUES ('job', 2147483647);
            PRAGMA user_version = 8;
        `)
    } finally { original.close() }
    for (let n = 0; n < 2; n++) {
        const storage = createStorage(dir)
        try {
            const ledger = new DatabaseLedger(storage)
            ledger.recover()
            assert.equal(ledger.usesDatasource("source"), true)
            const task = storage.db.prepare("SELECT state, instance, pid FROM database_approvals JOIN database_executors ON approval=id").get()
            assert.deepEqual(task, { state: "executing", instance: null, pid: 2147483647 })
        } finally { storage.close() }
    }
})

test("a restored catalog rechecks cached availability and references without changing any document", t => {
    const dir = emptyDirectory(t)
    const source = randomUUID()
    const current = documentFor(source)
    const cases = [
        { id: randomUUID(), document: current, unavailable: false },
        { id: randomUUID(), document: { ...current, version: 1 }, unavailable: true },
        { id: randomUUID(), document: { ...current, components: [{ ...current.components[0], computed: [] }] }, unavailable: true },
    ]
    const original = createStorage(dir)
    try {
        for (const { id, document, unavailable } of cases) {
            original.db.prepare("INSERT INTO workspaces VALUES(?, ?, 3, ?)").run(id, JSON.stringify(document), new Date().toISOString())
            original.db.prepare("INSERT INTO workspace_summaries VALUES(?, ?)").run(id, JSON.stringify({ unavailable: !unavailable }))
        }
        original.db.exec("DELETE FROM pending_workspace_references; PRAGMA user_version = 8;")
    } finally { original.close() }
    for (let open = 0; open < 2; open++) {
        const storage = createStorage(dir)
        try {
            const store = new WorkspaceStore(storage)
            const entries = store.summaries()
            assert.equal(entries.length, cases.length)
            for (const { id, document, unavailable } of cases) {
                assert.equal(entries.find(item => item.id === id)?.unavailable, unavailable)
                if (unavailable) assert.throws(() => store.requireWorkspace(id), { reason: "workspace_document_unavailable" })
                else assert.equal(store.requireWorkspace(id).document.title, current.title)
                assert.deepEqual(storage.db.prepare("SELECT document, revision FROM workspaces WHERE id=?").get(id),
                    { document: JSON.stringify(document), revision: 3 })
            }
            assert.throws(() => store.usesDatasource(source), { reason: "workspace_document_unavailable" })
        } finally { storage.close() }
    }
})

test("v4 encrypted undo and redo entries survive upgrade without invented timestamps", (t) => {
    const dir = emptyDirectory(t)
    const id = randomUUID()
    const document = workspaceDocumentSchema.parse(documentFor(randomUUID()))
    const original = createStorage(dir)
    try {
        original.db.exec(`
            DROP TABLE workspace_transform_state;
            DROP TABLE workspace_transform_sources;
            DROP INDEX workspace_history_revision;
            ALTER TABLE workspace_history DROP COLUMN active;
            PRAGMA user_version = 4;
        `)
        original.db.prepare("INSERT INTO workspaces VALUES(?, ?, 4, ?)").run(id, JSON.stringify(document), new Date().toISOString())
        const insert = original.db.prepare("INSERT INTO workspace_history VALUES (?, ?, ?, ?)")
        for (const [direction, revision] of [["undo", 1], ["redo", 3]] as const) {
            const payload = original.seal({ workspaceId: id, direction, revision, document })
            insert.run(id, direction, revision, payload)
        }
    } finally { original.close() }
    const upgraded = createStorage(dir)
    try {
        const history = new WorkspaceHistory(upgraded)
        assert.equal(history.next(id, "undo").revision, 1)
        assert.equal(history.next(id, "redo").revision, 3)
        assert.deepEqual(history.select(id, 1).document, document)
        assert.deepEqual(history.snapshots(id).map((item) => [item.revision, item.updatedAt]), [[3, undefined], [1, undefined]])
    } finally { upgraded.close() }
})

test("failed migrations roll back schema and version, and future versions are refused", (t) => {
    const { dir, path } = archive(t)
    const db = new Database(path)
    try {
        db.exec("CREATE TABLE create_receipts(resource_id TEXT)")
        assert.throws(() => createStorage(dir), /duplicate column name/)
        assert.equal(db.pragma("user_version", { simple: true }), 0)
        assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all(), [{ name: "create_receipts" }])
        db.pragma("user_version = 999")
        assert.throws(() => createStorage(dir), /Unsupported Shuriva storage version/)
        assert.equal(db.pragma("user_version", { simple: true }), 999)
    } finally { db.close() }
})

test("deleted workspaces, databases and file imports never replay stale 201 responses", async (t) => {
    const { app, storage, login, createSqliteFile } = await createFixture(t)
    const headers = { ...WRITE_HEADERS, cookie: await login() }
    const create = async (url: string, payload: object) => {
        const key = randomUUID()
        const send = () => app.inject({ method: "POST", url, headers: { ...headers, "idempotency-key": key }, payload })
        const created = await send()
        assert.equal(created.statusCode, 201, created.body)
        assert.deepEqual((await send()).json(), created.json())
        return { key, send, id: created.json<{ id: string }>().id }
    }
    const source = await create("/api/datasources", { name: "Local", engine: "sqlite", config: { path: createSqliteFile("active", ["A"]) } })
    const file = await create("/api/file-import", { name: "Import", files: [{ name: "report.csv", content: Buffer.from("id\n1\n").toString("base64") }],
        tables: [{ fileIndex: 0, sheet: "report", table: "report", mode: "add" }] })
    const workspace = await create("/api/workspaces", documentFor(source.id))
    for (const operation of [workspace, source, file]) {
        const result = operation === workspace
            ? await app.inject({ method: "DELETE", url: "/api/workspaces/" + operation.id, headers, payload: { revision: 1 } })
            : await app.inject({ method: "DELETE", url: "/api/datasources/" + operation.id, headers })
        assert.equal(result.statusCode, 200, result.body)
        const replay = await operation.send()
        assert.equal(replay.statusCode, 409)
        assert.equal(replay.json().code, "creation_removed")
        assert.deepEqual(storage.db.prepare("SELECT resource_id, response FROM create_receipts WHERE operation_key=?").get(operation.key),
            { resource_id: null, response: "" })
    }
    assert.equal(storage.db.prepare("SELECT 1 FROM workspaces").get(), undefined)
    assert.equal(storage.db.prepare("SELECT 1 FROM datasources").get(), undefined)
})

test("expiry closes replay before cleanup and retains the key to prevent duplicates", (t) => {
    const dir = emptyDirectory(t)
    const storage = createStorage(dir)
    const key = randomUUID()
    const request = { name: "A" }
    try {
        const op = new CreateOperations(storage).begin("datasource", key, request)
        storage.db.transaction(() => op.complete({ id: randomUUID(), name: "A" })).immediate()
        storage.db.prepare("UPDATE create_receipts SET expires_at = unixepoch()").run()
        assert.throws(() => op.replay(), { reason: "receipt_expired" })
    } finally { storage.close() }
    const reopened = createStorage(dir)
    try {
        const receipts = new CreateOperations(reopened)
        assert.deepEqual(reopened.db.prepare("SELECT state, response, resource_id FROM create_receipts").get(),
            { state: "expired", response: "", resource_id: null })
        assert.throws(() => receipts.begin("datasource", key, request).replay(), { reason: "receipt_expired" })
        assert.throws(() => receipts.begin("datasource", key, {}).replay(), { reason: "idempotency_conflict" })
    } finally { reopened.close() }
})
