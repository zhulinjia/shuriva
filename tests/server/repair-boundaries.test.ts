import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import test from "node:test"
import { createStorage, openStorageReadOnly } from "../../server/storage.js"
import { CreateOperations } from "../../server/create-operation.js"
import { AdminAccountChange } from "../../server/auth/admin-account.js"
import { AuthStore } from "../../server/auth/store.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

test("a restored instance verifies the key before accepting writes, including pre-verifier databases", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "shuriva-key-pair-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, "master.key")
    for (const legacy of [false, true]) {
        const storage = createStorage(dir)
        const correct = readFileSync(path)
        storage.db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES ('ai', ?)").run(storage.seal({ example: 1 }))
        if (legacy) storage.db.prepare("DELETE FROM settings WHERE key='storage-key-check-v1'").run()
        storage.close()
        writeFileSync(path, randomBytes(32))
        assert.throws(() => createStorage(dir))
        writeFileSync(path, correct)
        const restored = createStorage(dir)
        const row = restored.db.prepare<[], {value: string}>("SELECT value FROM settings WHERE key='ai'").get()!
        assert.deepEqual(restored.open(row.value), { example: 1 })
        const reader = openStorageReadOnly(dir)
        try {
            assert.deepEqual(reader.open(row.value), { example: 1 })
            assert.equal(reader.db.readonly, true)
        } finally {
            reader.close()
        }
        assert.equal(reader.db.open, false)
        assert.equal(restored.db.open, true)
        restored.close()
    }
})

test("administrator recovery compares the credentials read before prompting", async (t) => {
    const { storage } = await createFixture(t)
    const store = new AuthStore(storage.db)
    const first = new AdminAccountChange(store, true)
    const stale = new AdminAccountChange(store, true)
    await first.save(first.username!, "new-test-password-one")
    const updated = store.readCredentials()
    await assert.rejects(stale.save(stale.username!, "new-test-password-two"), { code: "conflict" })
    assert.deepEqual(store.readCredentials(), updated)
})

test("created connections, file sources and workspaces replay the committed operation", async (t) => {
    const { app, storage, login, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const post = async (url: string, payload: object) => {
        const headers = { ...WRITE_HEADERS, cookie, "idempotency-key": randomUUID() }
        const send = () => app.inject({ method: "POST", url, headers, payload })
        const pair = await Promise.all([send(), send()])
        assert.deepEqual(pair.map((x) => x.statusCode), [201, 201], pair.map((x) => x.body).join(" "))
        assert.deepEqual(pair[0].json(), pair[1].json())
        const replay = await send()
        assert.deepEqual(replay.json(), pair[0].json())
        return { id: replay.json<{id: string}>().id, headers }
    }
    const config = { name: "test", engine: "sqlite", config: { path: createSqliteFile("records", ["one"]) } }
    const db = await post("/api/datasources", config)
    const different = await app.inject({ method: "POST", url: "/api/datasources", headers: db.headers, payload: { ...config, name: "other" } })
    assert.equal(different.statusCode, 409)
    await post("/api/file-import", { name: "sheet", files: [{name:"items.csv", content:Buffer.from("id,name\n1,A").toString("base64")}],
        tables: [{ fileIndex: 0, sheet: "items", table: "items", mode: "add" }] })
    await post("/api/workspaces", documentFor(db.id))
    assert.equal(storage.db.prepare("SELECT id FROM datasources").all().length, 2)
    assert.equal(storage.db.prepare("SELECT id FROM workspaces").all().length, 1)
    assert.equal(storage.db.prepare("SELECT kind FROM create_receipts").all().length, 3)
})

test("creation receipts keep request identities separate and roll back with the write", async (t) => {
    const { storage } = await createFixture(t)
    const operations = new CreateOperations(storage)
    const key = randomUUID()
    const first = operations.begin("workspace", key, { title: "A" })
    const other = operations.begin("datasource", key, { name: "B" })
    const result = { id: "created" }
    assert.throws(() => first.complete(result), /requires a write transaction/)
    assert.throws(storage.db.transaction(() => {
        first.complete(result)
        throw new Error("roll back")
    }), /roll back/)
    assert.equal(first.replay(), undefined)
    storage.db.transaction(() => first.complete(result)).immediate()
    assert.deepEqual(operations.begin("workspace", key, { title: "A" }).replay(), result)
    assert.equal(other.replay(), undefined)
    assert.throws(() => operations.begin("workspace", key, { title: "B" }).replay(), { reason: "idempotency_conflict" })
})

test("catalog isolates restored documents and stale deletion leaves the newer workspace intact", async (t) => {
    const { app, storage, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const src = await createSource(cookie, "records", createSqliteFile("records", ["A", "B"]))
    const document = documentFor(src)
    const base = "/api/workspaces"
    const res = await app.inject({ method: "POST", url: base, headers, payload: document })
    assert.equal(res.statusCode, 201)
    const url = base + "/" + res.json().id
    assert.equal((await app.inject({ method: "PUT", url, headers, payload: { revision: 1, document: { ...document, title: "new" } } })).statusCode, 200)
    assert.equal((await app.inject({ method: "DELETE", url, headers, payload: { revision: 1 } })).statusCode, 409)
    storage.db.prepare("INSERT INTO workspaces(id,document,revision,updated_at) VALUES(?,?,1,?)").run(randomUUID(), '{"version":99}', new Date().toISOString())
    const rows = (await app.inject({ url: base + "?view=summary", headers })).json()
    assert.equal(rows.length, 2)
    assert.ok(rows.some((row: { unavailable: boolean }) => row.unavailable))
    assert.ok(rows.some((row: { title: string }) => row.title === "new"))
    assert.ok(rows.every((row: object) => !("document" in row)))
    assert.equal((await app.inject({ url: base, headers })).statusCode, 200)
    const table = { componentId: "table", revision: 2, params: { search: { field: "name", value: "A" } } }
    const query = (payload: object) => app.inject({method: "POST", url: url + "/query", headers:{...headers, "x-shuriva-page-info": "1"}, payload})
    assert.equal((await query({...table, revision: 1})).statusCode, 409)
    const filtered = await query(table)
    assert.equal(filtered.statusCode, 200, filtered.body)
    assert.equal(filtered.json().rows.length, 1)
    assert.equal(filtered.json().hasMore, false)
    const exactPage = await query({...table, params: {}})
    assert.equal(exactPage.json().rows.length, 2)
    assert.equal(exactPage.json().hasMore, false)
    assert.equal((await app.inject({ method: "DELETE", url, headers, payload: { revision: 2 } })).statusCode, 200)
})
