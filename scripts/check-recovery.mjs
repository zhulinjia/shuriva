import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { randomBytes, randomUUID } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { hash } from "argon2"
import Database from "better-sqlite3"
import { createApp } from "../dist-server/server/app.js"
import { AdminAccountChange } from "../dist-server/server/auth/admin-account.js"
import { SessionService } from "../dist-server/server/auth/session.js"
import { AuthStore } from "../dist-server/server/auth/store.js"
import { SecretCodec } from "../dist-server/server/secrets.js"
import { createStorage, openStorageReadOnly } from "../dist-server/server/storage.js"
import { releaseVersion } from "../dist-server/server/operations/readiness.js"
import { storageVersion } from "../dist-server/server/storage-format.js"

async function inspect(directory, expected) {
    const result = await promisify(execFile)(process.execPath, ["dist-server/server/operations/inspect.js", directory], {
        windowsHide: true, timeout: 10000,
    }).catch(error => {
        if (error.code !== 2 || expected === "ready") throw error
        return error
    })
    const report = JSON.parse(result.stdout)
    assert.equal(report.release, releaseVersion)
    assert.equal(report.requiredStorage, storageVersion)
    assert.equal(report.status, expected)
}

const credentials = { username: "admin", password: randomBytes(24).toString("hex") }
const legacyId = randomUUID()
const sourceId = randomUUID()
const record = { id: 1, name: "Historical order" }

// Reproduce the pre-versioning columns used by this fixture. External SQLite stays outside the instance backup.
async function seedLegacy(directory, path) {
    mkdirSync(directory)
    const external = new Database(path)
    try {
        external.exec("CREATE TABLE records(id INTEGER PRIMARY KEY, name TEXT)")
        external.prepare("INSERT INTO records VALUES(?, ?)").run(record.id, record.name)
    } finally {
        external.close()
    }
    const key = randomBytes(32)
    writeFileSync(join(directory, "master.key"), key, { mode: 0o600 })
    const codec = new SecretCodec(key)
    const db = new Database(join(directory, "shuriva.sqlite"))
    try {
        db.exec(`
            CREATE TABLE admin(id INTEGER PRIMARY KEY CHECK(id = 1), username TEXT NOT NULL, password_hash TEXT NOT NULL);
            CREATE TABLE datasources(id TEXT PRIMARY KEY, name TEXT NOT NULL, engine TEXT NOT NULL,
                encrypted_config TEXT NOT NULL, created_at TEXT NOT NULL);
            CREATE TABLE workspaces(id TEXT PRIMARY KEY, document TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL);
        `)
        const now = new Date().toISOString()
        db.prepare("INSERT INTO admin VALUES(1, ?, ?)").run(credentials.username, await hash(credentials.password))
        db.prepare("INSERT INTO datasources VALUES(?, 'History', 'sqlite', ?, ?)").run(sourceId, codec.seal({ path }), now)
        const document = {
            version: 3, title: "History", description: "",
            queries: [{ id: "list", datasourceId: sourceId, table: "records", fields: ["id", "name"], limit: 2,
                operation: { id: "data.query", version: 2 }, sql: "SELECT id, name FROM records" }],
            components: [{ id: "orders", type: "table", title: "Orders", queryId: "list" }],
        }
        db.prepare("INSERT INTO workspaces VALUES(?, ?, 7, ?)").run(legacyId, JSON.stringify(document), now)
    } finally {
        db.close()
    }
}

// An offline restore also reinstates the credentials and sessions present at backup time.
async function resetRestoredAccount(storage, previousCookie) {
    const store = new AuthStore(storage.db)
    const session = new SessionService(store)
    const token = previousCookie.split("=")[1]
    assert.equal(session.isAuthenticated(token), true)
    const change = new AdminAccountChange(store, true)
    const password = randomBytes(24).toString("hex")
    await change.save(change.username, password)
    assert.equal(session.isAuthenticated(token), false)
    return { username: change.username, password }
}

async function withServer(directory, check, previousCookie) {
    const storage = createStorage(directory)
    try {
        assert.equal(storage.db.pragma("user_version", { simple: true }), storageVersion)
        assert.equal(storage.db.pragma("integrity_check", { simple: true }), "ok")
        assert.deepEqual(storage.db.pragma("foreign_key_check"), [])
        const account = previousCookie ? await resetRestoredAccount(storage, previousCookie) : credentials
        const app = await createApp(storage, { serveStatic: true })
        try {
            const origin = await app.listen({ host: "127.0.0.1", port: 0 })
            const { stdout } = await promisify(execFile)(process.execPath, ["scripts/health.mjs"], {
                env: { ...process.env, SHURIVA_PORT: new URL(origin).port }, timeout: 10_000,
            })
            assert.match(stdout, /Shuriva 服务可用/)
            const headers = { origin, "x-shuriva-request": "1", "content-type": "application/json" }
            async function post(path, body, status = 200, method = "POST") {
                const response = await fetch(origin + "/api" + path, {
                    method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
                })
                assert.equal(response.status, status, path + " returned " + response.status)
                assert.equal(response.headers.get("cache-control"), "no-store")
                return response
            }
            const entry = await fetch(origin + "/workspaces/" + legacyId)
            assert.equal(entry.status, 200)
            assert.notEqual(entry.headers.get("cache-control"), "no-store")
            assert.match(await entry.text(), /<script[^>]+src="\/assets\//)
            const path = "/workspaces/" + legacyId + "/query"
            const payload = { revision: 7, componentId: "orders" }
            await post(path, payload, 401)
            if (previousCookie) {
                headers.cookie = previousCookie
                await post(path, payload, 401)
                delete headers.cookie
                await post("/auth/login", credentials, 401)
            }
            const login = await post("/auth/login", account)
            const cookie = login.headers.get("set-cookie")
            assert.ok(cookie?.includes("HttpOnly"))
            headers.cookie = cookie.split(";")[0]
            if (!previousCookie) await allowRead(post, sourceId, "records", ["id", "name"])
            const results = await (await post(path, payload)).json()
            assert.deepEqual(results.rows, [record])
            await post(path, { ...payload, revision: 6 }, 409)
            return { saved: await check(post), cookie: headers.cookie }
        } finally {
            await app.close()
        }
    } finally {
        storage.close()
    }
}

async function allowRead(post, id, name, columns, expectedFileRevision) {
    await post("/datasources/" + id + "/metadata", {
        revision: 0, expectedFileRevision, tables: [], relations: [],
        access: { version: 3, tables: [{ name, columns: columns.map(column => ({ name: column, allowAiValues: false, permissionOrigin: "auto" })) }] },
    }, 200, "PUT")
}

async function addSnapshot(post) {
    const source = await (await post("/file-import", {
        name: "Imported",
        files: [{ name: "orders.csv", content: Buffer.from("id\n1\n2\n3\n").toString("base64") }],
        tables: [{ fileIndex: 0, sheet: "orders", table: "orders", mode: "add" }],
    }, 201)).json()
    await allowRead(post, source.id, "orders", ["id"], 1)
    const saved = await (await post("/workspaces", {
        version: 3, title: "Import",
        queries: [{ id: "orders", datasourceId: source.id, table: "orders", fields: ["id"],
            operation: { id: "data.query", version: 2 }, sql: "SELECT id FROM orders" }],
        components: [{ type: "count", id: "total", title: "Total", queryId: "orders" }],
    }, 201)).json()
    await checkSnapshot(post, saved)
    return saved
}

async function checkSnapshot(post, saved) {
    const result = await post("/workspaces/" + saved.id + "/query", { componentId: "total", revision: saved.revision })
    assert.deepEqual((await result.json()).rows, [{ count: 3 }])
}

function checkRollback(directory, path) {
    const storage = openStorageReadOnly(directory)
    try {
        assert.equal(storage.db.pragma("user_version", { simple: true }), 0)
        assert.deepEqual(storage.db.prepare("SELECT id, revision FROM workspaces").all(), [{ id: legacyId, revision: 7 }])
        const source = storage.db.prepare("SELECT encrypted_config FROM datasources WHERE id = ?").get(sourceId)
        assert.deepEqual(storage.open(source.encrypted_config), { path })
    } finally {
        storage.close()
    }
}

// This process uses a random local port and never takes a caller's application data directory.
delete process.env.SHURIVA_ORIGIN
delete process.env.SHURIVA_PRODUCTION
delete process.env.SHURIVA_SECURE_COOKIE
const root = mkdtempSync(join(tmpdir(), "shuriva-recovery-"))
try {
    const path = join(root, "external.sqlite")
    const live = join(root, "live")
    const backup = join(root, "legacy-backup")
    const restored = join(root, "restored")
    const rollback = join(root, "rollback")
    await seedLegacy(live, path)
    await inspect(live, "upgrade-required")
    cpSync(live, backup, { recursive: true })
    const { saved, cookie } = await withServer(live, addSnapshot)
    // Make the previous working path unavailable, including its file snapshots.
    await inspect(live, "ready")
    const archive = join(root, "current-backup")
    renameSync(live, archive)
    cpSync(archive, restored, { recursive: true })
    await withServer(restored, (post) => checkSnapshot(post, saved), cookie)
    await inspect(restored, "ready")
    const key = join(restored, "master.key")
    renameSync(key, key + ".saved")
    assert.throws(() => createStorage(restored), /Master key is missing/)
    writeFileSync(key, randomBytes(32), { mode: 0o600 })
    assert.throws(() => createStorage(restored), /authenticate|Master key does not match/)
    cpSync(backup, rollback, { recursive: true })
    await inspect(rollback, "upgrade-required")
    checkRollback(rollback, path)
    console.log("Recovery passed: storage upgrade, compiled SPA/API, old session and password revoked, current workspace reads, snapshot, keys and rollback data.")
} finally {
    rmSync(root, { recursive: true, force: true })
}
