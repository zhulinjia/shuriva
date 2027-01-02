import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, parse, resolve } from "node:path"
import test, { type TestContext } from "node:test"
import { createApplication } from "../../server/application.js"
import { runBackup } from "../../server/operations/backup-run.js"
import { createStorage } from "../../server/storage.js"
import { snapshotFilename, storagePaths } from "../../server/storage-paths.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"

function fixture(t: TestContext) {
    const parent = realpathSync(tmpdir())
    const root = mkdtempSync(join(parent, "shuriva-offline-"))
    t.after(() => {
        assert.equal(dirname(realpathSync(root)), parent)
        rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    })
    const live = join(root, "sensitive-instance")
    const archive = join(root, "archive")
    const restored = join(root, "restored")
    const create = () => runBackup(["create", live, archive, "--offline"])
    const verify = () => runBackup(["verify", archive])
    const restore = () => runBackup(["restore", archive, restored, "--offline"])
    const stages = () => readdirSync(root).filter(name => name.startsWith(".shuriva-stage-"))
    return { root, live, archive, restored, create, verify, restore, stages }
}

function cli(...args: string[]) {
    const result = spawnSync(process.execPath, ["--import", "tsx", resolve("server/operations/backup.ts"), ...args],
        { encoding: "utf8", windowsHide: true, timeout: 30_000 })
    assert.equal(result.error, undefined)
    assert.doesNotMatch(result.stdout + result.stderr, /sensitive-instance|private-file|fixture-private|account-secret|\.sqlite|Error:/)
    return { status: result.status, output: result.stdout + result.stderr }
}

async function populate(live: string) {
    const storage = createStorage(live)
    const app = createApplication(storage)
    try {
        storage.db.prepare("INSERT INTO sessions VALUES (?,?)").run("old-session", Date.now() + 3600_000)
        const history = storage.seal({ note: "fixture-private" })
        storage.db.prepare("INSERT INTO assistant_dialogue_snapshots VALUES (?,?,?,?)").run("branch", "old-session", history, history.length)
        storage.db.prepare("INSERT INTO admin VALUES (1,?,?)").run("offline-admin", "account-secret")
        storage.db.prepare("INSERT INTO settings VALUES ('ai',?)").run(storage.seal({ note: "fixture-private" }))
        const external = join(dirname(live), "private-file.sqlite")
        storage.db.prepare("INSERT INTO datasources VALUES (?,?,?,?,?)")
            .run(randomUUID(), "external", "sqlite", storage.seal({ path: external }), new Date().toISOString())
        const { id } = await app.fileImports.create({
            name: "orders",
            files: [{ name: "orders.csv", content: Buffer.from("id\n1\n2\n").toString("base64") }],
            tables: [{ fileIndex: 0, sheet: "orders", table: "orders", mode: "add" }],
        })
        const document = workspaceDocumentSchema.parse({
            version: 3, title: "订单", queries: [{ id: "orders", datasourceId: id, table: "orders", fields: ["id"], operation: { id: "data.query", version: 2 } as const, sql: "SELECT id FROM orders" }],
            components: [{ id: "table", type: "table", title: "订单", queryId: "orders" }],
        })
        const store = new WorkspaceStore(storage)
        const saved = store.create(document)
        store.update(saved.id, 1, { ...document, title: "新订单" })
        return { id, workspaceId: saved.id }
    } finally {
        await app.close()
        storage.close()
    }
}

test("offline CLI preserves imported snapshots, history and key, revokes sessions only in restored copy", async t => {
    const { root, live, archive, restored, stages } = fixture(t)
    const { id, workspaceId } = await populate(live)
    const paths = storagePaths(live)
    const file = snapshotFilename(id)
    writeFileSync(join(live, "extra.sqlite"), "unknown")
    mkdirSync(paths.apiCacheDir, { recursive: true })
    writeFileSync(join(paths.apiCacheDir, "temporary.sqlite"), "private page cache")
    writeFileSync(join(paths.snapshotsDir, snapshotFilename(randomUUID())), "unregistered")
    const original = readFileSync(paths.dbPath)
    const created = cli("create", live, archive, "--offline")
    assert.equal(created.status, 0, created.output)
    assert.deepEqual(readdirSync(archive).sort(), ["file-sources", "master.key", "shuriva-backup.json", "shuriva.sqlite"])
    assert.deepEqual(readdirSync(storagePaths(archive).snapshotsDir), [file])
    assert.deepEqual(readFileSync(paths.dbPath), original)
    renameSync(live, join(root, "original"))
    const checked = cli("verify", archive)
    assert.equal(checked.status, 0, checked.output)
    const copied = cli("restore", archive, restored, "--offline")
    assert.equal(copied.status, 0, copied.output)
    assert.deepEqual(readFileSync(storagePaths(archive).dbPath), original)
    assert.deepEqual(readFileSync(storagePaths(archive).keyPath), readFileSync(storagePaths(restored).keyPath))
    assert.equal(existsSync(join(restored, "shuriva-backup.json")), false)
    assert.equal(existsSync(storagePaths(restored).apiCacheDir), false)
    const storage = createStorage(restored)
    const app = createApplication(storage)
    try {
        assert.equal(storage.db.prepare("SELECT COUNT(*) FROM sessions").pluck().get(), 0)
        assert.equal(storage.db.prepare("SELECT COUNT(*) FROM assistant_dialogue_snapshots").pluck().get(), 0)
        assert.equal(storage.db.prepare("SELECT username FROM admin").pluck().get(), "offline-admin")
        const store = new WorkspaceStore(storage)
        const saved = store.requireWorkspace(workspaceId)
        assert.equal(saved.document.title, "新订单")
        assert.equal(store.history.snapshots(workspaceId)[0]?.document?.title, "订单")
        assert.deepEqual(await app.sources.execute(saved.document.queries[0]!), [{ id: 1 }, { id: 2 }])
    } finally { await app.close(); storage.close() }
    assert.deepEqual(stages(), [])
})

test("active instance, key mismatch, missing snapshot and corrupt archives never publish partial targets", async t => {
    const { live, archive, restored, create, verify, restore, stages } = fixture(t)
    const { id } = await populate(live)
    const livePaths = storagePaths(live)
    const opened = createStorage(live)
    try { assert.throws(create) } finally { opened.close() }
    const key = readFileSync(livePaths.keyPath)
    writeFileSync(livePaths.keyPath, randomBytes(32))
    assert.equal(cli("create", live, archive, "--offline").status, 1)
    writeFileSync(livePaths.keyPath, key)
    const original = join(livePaths.snapshotsDir, snapshotFilename(id))
    renameSync(original, original + ".gone")
    assert.throws(create)
    assert.equal(existsSync(archive), false)
    renameSync(original + ".gone", original)
    create()
    const copied = storagePaths(archive)
    for (const path of [copied.keyPath, copied.dbPath, join(copied.snapshotsDir, snapshotFilename(id)), join(archive, "shuriva-backup.json")]) {
        const before = readFileSync(path)
        writeFileSync(path, Buffer.concat([before.subarray(0, -1), Buffer.from([before.at(-1)! ^ 1])]))
        assert.throws(verify)
        assert.throws(restore)
        assert.equal(existsSync(restored), false)
        writeFileSync(path, before)
    }
    verify()
    assert.deepEqual(stages(), [])
})

test("explicit offline mode, isolated absolute paths, no links and no overwrites are mandatory", t => {
    const { root, live, archive, restored, create, restore, stages } = fixture(t)
    createStorage(live).close()
    assert.throws(() => runBackup(["create", live, archive]))
    assert.throws(() => runBackup(["create", live, "relative", "--offline"]))
    assert.throws(() => runBackup(["create", live, parse(live).root, "--offline"]))
    assert.throws(() => runBackup(["create", live, join(live, "nested"), "--offline"]))
    assert.throws(() => runBackup(["create", live, live, "--offline"]))
    const link = join(root, "link")
    symlinkSync(live, link, process.platform === "win32" ? "junction" : "dir")
    assert.throws(() => runBackup(["create", link, archive, "--offline"]))
    assert.throws(() => runBackup(["create", live, join(link, "nested"), "--offline"]))
    const hardlink = join(root, "key-alias")
    linkSync(storagePaths(live).keyPath, hardlink)
    assert.throws(create)
    rmSync(hardlink)
    create()
    assert.throws(create)
    mkdirSync(restored)
    assert.throws(restore)
    assert.deepEqual(readdirSync(restored), [])
    assert.throws(() => runBackup(["restore", archive, live, "--offline"]))
    assert.deepEqual(stages(), [])
})
