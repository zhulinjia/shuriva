import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test, { type TestContext } from "node:test"
import { createApplication } from "../../server/application.js"
import { runBackup } from "../../server/operations/backup-run.js"
import { createStorage } from "../../server/storage.js"
import { snapshotFilename, storagePaths } from "../../server/storage-paths.js"

function fixture(t: TestContext) {
    const parent = realpathSync(tmpdir())
    const root = mkdtempSync(join(parent, "shuriva-auto-test-"))
    t.after(() => {
        assert.equal(realpathSync(root), root)
        assert.equal(dirname(root), parent)
        rmSync(root, { recursive: true, maxRetries: 3 })
    })
    const live = join(root, "private-test-instance")
    const directory = join(root, "private-backups")
    mkdirSync(directory)
    const create = () => runBackup(["auto", live, directory, "--offline"])
    const check = () => runBackup(["check", directory, "24"])
    const entries = () => readdirSync(directory).sort().map(name => join(directory, name))
    return { root, live, directory, create, check, entries }
}

function cli(expected: number, ...args: string[]) {
    const result = spawnSync(process.execPath, ["--import", "tsx", resolve("server/operations/backup.ts"), ...args],
        { windowsHide: true, encoding: "utf8", timeout: 30_000 })
    assert.equal(result.error, undefined)
    assert.equal(result.status, expected)
    assert.doesNotMatch(result.stdout + result.stderr, /private-test-instance|private-backups|master.key|Error:/)
    return result.stdout
}

test("unattended CLI independently verifies each archive and trial-restores the latest including file snapshots", async t => {
    const { live, directory, check, entries } = fixture(t)
    const storage = createStorage(live)
    const app = createApplication(storage)
    let id: string
    try {
        storage.db.prepare("INSERT INTO sessions VALUES (?, ?)").run("old-session", Date.now() + 3600_000)
        const file = await app.fileImports.create({
            name: "orders",
            files: [{ name: "orders.csv", content: Buffer.from("id\n1\n2\n").toString("base64") }],
            tables: [{ fileIndex: 0, sheet: "orders", table: "orders", mode: "add" }],
        })
        id = file.id
    } finally {
        await app.close()
        storage.close()
    }
    cli(1, "check", directory, "24")
    cli(1, "auto", live, directory)
    assert.deepEqual(entries(), [])
    assert.match(cli(0, "auto", live, directory, "--offline"), /shuriva-auto-/)
    const first = entries()[0]!
    const original = readFileSync(storagePaths(first).dbPath)
    cli(0, "auto", live, directory, "--offline")
    assert.equal(entries().length, 2)
    assert.match(cli(0, "check", directory, "24"), /试恢复通过/)
    const latest = entries()[1]!
    assert.deepEqual(readFileSync(storagePaths(live).dbPath), original)
    assert.deepEqual(readFileSync(storagePaths(first).dbPath), original)
    assert.deepEqual(readFileSync(storagePaths(latest).dbPath), original)
    const snapshot = join(storagePaths(latest).snapshotsDir, snapshotFilename(id))
    writeFileSync(snapshot, "broken")
    assert.throws(check)
    cli(1, "check", directory, "24")
    assert.doesNotThrow(() => runBackup(["verify", first]))
    assert.equal(entries().length, 2)
})

test("freshness uses the signed UTC timestamp and rejects a renamed, modified or future archive", t => {
    const { live, directory, create, check, entries, root } = fixture(t)
    createStorage(live).close()
    const now = Date.UTC(2026, 11, 18, 12)
    t.mock.timers.enable({ apis: ["Date"], now })
    create()
    create()
    assert.equal(entries().length, 2, "A shared timestamp must not cause two jobs to overwrite the same archive")
    const latest = entries()[1]!
    const manifest = join(latest, "shuriva-backup.json")
    t.mock.timers.setTime(now + 24 * 3600_000)
    assert.match(check(), /2026-12-18T12:00:00.000Z/)
    t.mock.timers.setTime(now + 24 * 3600_000 + 1)
    utimesSync(manifest, new Date(), new Date())
    assert.throws(check, /已过期/)
    const renamed = latest.replace("2026-12-18T", "2026-12-19T")
    renameSync(latest, renamed)
    assert.throws(check)
    renameSync(renamed, latest)
    const original = readFileSync(manifest, "utf8")
    writeFileSync(manifest, original.replace("2026-12-18T", "2026-12-19T"))
    assert.throws(check)
    writeFileSync(manifest, original)
    t.mock.timers.setTime(now - 1)
    const restored = join(root, "restored")
    assert.throws(check, /系统时钟/)
    assert.throws(() => runBackup(["verify", latest]), /系统时钟/)
    assert.throws(() => runBackup(["restore", latest, restored, "--offline"]), /系统时钟/)
    assert.equal(existsSync(restored), false)
    for (const hours of ["", "-1", "0", "1.5", "Infinity", "1e2", "9007199254740991"]) {
        assert.throws(() => runBackup(["check", directory, hours]))
    }
})

test("automatic backups retain offline, path isolation and single-instance protections", t => {
    const { root, live, directory, create, entries } = fixture(t)
    const storage = createStorage(live)
    try {
        assert.throws(create, /--offline/)
        assert.deepEqual(entries(), [])
    } finally { storage.close() }
    const auto = (target: string) => runBackup(["auto", live, target, "--offline"])
    const nested = join(live, "nested")
    mkdirSync(nested)
    for (const path of ["relative", nested, root, join(root, "missing"), live]) assert.throws(() => auto(path))
    const link = join(root, "alias")
    symlinkSync(directory, link, process.platform === "win32" ? "junction" : "dir")
    assert.throws(() => auto(link))
    create()
    const first = entries()[0]!
    assert.throws(() => auto(first))
    assert.throws(() => auto(storagePaths(first).snapshotsDir))
    const other = join(root, randomUUID())
    createStorage(other).close()
    assert.throws(() => runBackup(["auto", other, directory, "--offline"]), /其他实例/)
    assert.deepEqual(entries(), [first])
    assert.doesNotThrow(() => runBackup(["verify", first]))
})

test("the latest check catches a restore-only failure even when ordinary verification passes", t => {
    const { live, create, check, entries } = fixture(t)
    const storage = createStorage(live)
    try {
        storage.db.exec("CREATE TRIGGER audit_sessions AFTER DELETE ON sessions BEGIN SELECT 1; END")
    } finally { storage.close() }
    create()
    assert.doesNotThrow(() => runBackup(["verify", entries()[0]!]))
    assert.throws(check)
})
