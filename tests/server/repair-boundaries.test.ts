import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import test from "node:test"
import { createApp } from "../../server/app.js"
import { DEFAULT_REQUEST_BODY_BYTES } from "../../server/request-limits.js"
import { createStorage, openStorageReadOnly } from "../../server/storage.js"
import { CreateOperations } from "../../server/create-operation.js"
import { AdminAccountChange } from "../../server/auth/admin-account.js"
import { AuthStore } from "../../server/auth/store.js"
import { workspaceSummaryListSchema } from "../../shared/schemas/workspace-summary.js"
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

test("administrator creation, reset and login require two characters without truncating long passwords", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "shuriva-admin-password-"))
    const storage = createStorage(dir)
    const app = await createApp(storage)
    t.after(async () => {
        await app.close()
        storage.close()
        rmSync(dir, { recursive: true, force: true })
    })
    const store = new AuthStore(storage.db)
    const login = (password: string) => app.inject({
        method: "POST", url: "/api/auth/login", headers: WRITE_HEADERS, payload: { username: "admin", password },
    })
    const create = new AdminAccountChange(store, false)
    for (const tooShort of ["", "x", "密", "😀"]) {
        await assert.rejects(create.save("admin", tooShort), { code: "invalid_input" })
        assert.equal((await login(tooShort)).statusCode, 400)
    }
    await create.save("admin", "ab")
    const first = await login("ab")
    assert.equal(first.statusCode, 200)
    const cookie = first.cookies[0]!
    const session = () => app.inject({ method: "GET", url: "/api/auth/session", cookies: { [cookie.name]: cookie.value } })
    assert.equal((await session()).statusCode, 200)

    const reset = new AdminAccountChange(store, true)
    await assert.rejects(reset.save("admin", "x"), { code: "invalid_input" })
    const oversized = "密".repeat(Math.ceil(DEFAULT_REQUEST_BODY_BYTES / 3))
    await assert.rejects(reset.save("admin", oversized), { code: "invalid_input" })
    assert.equal((await login(oversized)).statusCode, 413)
    assert.equal((await session()).statusCode, 200)
    await reset.save("admin", "密😀")
    assert.equal((await session()).statusCode, 401)
    assert.equal((await login("ab")).statusCode, 401)
    assert.equal((await login("密😀")).statusCode, 200)

    const prefix = "a".repeat(1024)
    await new AdminAccountChange(store, true).save("admin", prefix + "b")
    assert.equal((await login(prefix + "c")).statusCode, 401)
    assert.equal((await login(prefix + "b")).statusCode, 200)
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
    const schema = (await app.inject({ headers: db.headers, url: "/api/datasources/" + db.id + "/schema" })).json()
    const grant = await app.inject({ method: "PUT", headers: db.headers, url: "/api/datasources/" + db.id + "/metadata", payload: { ...schema.preferences, access: { version: 3, tables: [{ name: "records", columns: ["id","name","status"].map(readableField) }] } } })
    assert.equal(grant.statusCode, 200, grant.body)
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
    const staleUpdate = await app.inject({ method: "PUT", url, headers, payload: { revision: 1, document } })
    assert.equal(staleUpdate.statusCode, 409)
    assert.equal(staleUpdate.json().code, "workspace_revision_conflict")
    assert.equal((await app.inject({ method: "DELETE", url, headers, payload: { revision: 1 } })).statusCode, 409)
    storage.db.prepare("INSERT INTO workspaces(id,document,revision,updated_at) VALUES(?,?,1,?)").run(randomUUID(), '{"version":99}', new Date().toISOString())
    const catalog = await app.inject({ url: base, headers })
    assert.equal(catalog.statusCode, 200)
    const rows = workspaceSummaryListSchema.parse(catalog.json())
    assert.equal(rows.length, 2)
    assert.ok(rows.some(row => row.unavailable))
    const summary = rows.find(row => row.id === res.json().id)
    assert.ok(summary && !summary.unavailable)
    assert.deepEqual(summary.datasourceIds, [src])
    assert.equal(summary.title, "new")
    assert.equal(summary.componentCount, document.components.length)
    assert.equal(summary.revision, 2)
    const saved = (await app.inject({ url, headers })).json()
    assert.equal(saved.document.title, summary.title)
    assert.equal(saved.document.queries[0].datasourceId, src)
    const table = { componentId: "table", revision: 2, params: { table: { search: { fields: ["name"], value: "A" } } } }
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
    const removed = await app.inject({ method: "PUT", url, headers, payload: { revision: 2, document } })
    assert.equal(removed.statusCode, 404)
    assert.equal(removed.json().code, "workspace_deleted")
})
