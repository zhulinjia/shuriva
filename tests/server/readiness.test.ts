import assert from "node:assert/strict"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import Database from "better-sqlite3"
import { createStorage } from "../../server/storage.js"
import { join } from "node:path"
import { storageKeyMarker, storageVersion } from "../../server/storage-format.js"
import { releaseVersion } from "../../server/operations/readiness.js"
import { readInstanceConfiguration } from "../../server/operations/read-instance.js"
import { createFixture } from "./fixture.js"

test("probes are anonymous, local-only and do not disclose instance state or fill the audit log", async t => {
    const { app, storage } = await createFixture(t)
    async function probe(path: string, status: number) {
        const response = await app.inject({ url: "/health/" + path })
        assert.equal(response.statusCode, status)
        assert.equal(response.headers["cache-control"], "no-store")
        assert.deepEqual(response.json(), { status: status === 200 ? "ok" : "unavailable" })
    }
    await probe("live", 200)
    await probe("ready", 200)
    storage.db.exec("DELETE FROM admin")
    await probe("live", 200)
    await probe("ready", 503)
    storage.db.prepare("UPDATE settings SET value='damaged' WHERE key=?").run(storageKeyMarker)
    await probe("ready", 503)
    assert.equal(storage.db.prepare("SELECT 1 FROM audit").get(), undefined)
})

test("operator inspection never initializes a missing directory or upgrades an existing one", async t => {
    const { storage, directory } = await createFixture(t)
    function inspect(path: string, code: number) {
        const report = spawnSync(process.execPath, ["--import", "tsx", "server/operations/inspect.ts", path],
            { encoding: "utf8", timeout: 20000, windowsHide: true })
        assert.equal(report.status, code)
        assert.ok(!(report.stdout + report.stderr).includes(directory))
        return JSON.parse(report.stdout || report.stderr)
    }
    const missing = join(directory, "missing")
    assert.equal(inspect(missing, 1).status, "unavailable")
    assert.ok(!existsSync(missing))
    assert.equal(inspect(storage.dataDir, 1).status, "unavailable")
    const target = join(directory, "offline")
    const isolated = createStorage(target)
    isolated.db.prepare("INSERT INTO admin VALUES(1,'fixture','hash')").run()
    const read = () => readInstanceConfiguration(target, reader =>
        reader.db.prepare("SELECT username FROM admin").pluck().get())
    assert.equal(read(), "fixture")
    const database = isolated.db.name
    isolated.close()
    const files = readdirSync(target)
    assert.equal(read(), "fixture")
    assert.deepEqual(readdirSync(target), files)
    assert.deepEqual(inspect(target, 0), { release: releaseVersion, requiredStorage: storageVersion,
        storage: storageVersion, status: "ready" })
    assert.deepEqual(readdirSync(target), files)
    for (const [version, code, status] of [[10, 2, "upgrade-required"], [999, 2, "newer"], [-1, 1, "unavailable"]] as const) {
        const change = new Database(database)
        change.pragma(`user_version=${version}`)
        change.close()
        assert.equal(inspect(target, code).status, status)
        assert.deepEqual(readdirSync(target), files)
        const verify = new Database(database)
        try { assert.equal(verify.pragma("user_version", { simple: true }), version) } finally { verify.close() }
    }
})
