import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import {
    existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test, { type TestContext } from "node:test"
import { resolveDatasourcePath } from "../../server/datasources/adapters/sqlite.js"
import { ApiSnapshots, prepareEmpty } from "../../server/datasources/api/snapshot.js"
import { storagePaths } from "../../server/storage-paths.js"

const fields = [
    { key: "ID", path: ["ID"], type: "string" as const },
    { key: "id", path: ["id"], type: "integer" as const },
    { key: "flag", path: ["flag"], type: "boolean" as const, nullable: true },
    { key: "amount", path: ["amount"], type: "number" as const },
]
const row = { ID: "001", id: 1, flag: true, amount: 2.3 }
const read = { sql: "SELECT c0 AS code, c1 AS id, c2 AS flag, c3 AS amount FROM records WHERE __pos >= ? ORDER BY __pos", parameters: [0] }

function fixture(t: TestContext) {
    const parent = realpathSync(tmpdir())
    const dataDir = mkdtempSync(join(parent, "shuriva-api-snapshot-"))
    const storage = { dataDir }
    const snapshots = new ApiSnapshots(storage)
    t.after(async () => {
        await snapshots.close()
        assert.equal(realpathSync(dataDir), dataDir)
        assert.equal(dirname(dataDir), parent)
        rmSync(dataDir, { recursive: true, maxRetries: 3 })
    })
    return { storage, snapshots, ...storagePaths(dataDir) }
}

test("snapshot workers preflight without data, append disjoint pages and roll back the entire failed batch", async t => {
    const { snapshots, apiCacheDir } = fixture(t)
    const expected = await prepareEmpty(fields, read)
    assert.equal(expected.parameterCount, 1)
    assert.deepEqual(expected.columns.map(c => c.name), ["code", "id", "flag", "amount"])
    await assert.rejects(prepareEmpty(fields, { ...read, parameters: [] }), { reason: "sql_invalid" })
    await assert.rejects(prepareEmpty(fields, { sql: "DELETE FROM records", parameters: [] }), { reason: "sql_invalid" })
    assert.equal(existsSync(apiCacheDir), false)
    const snapshot = snapshots.create(fields)
    await Promise.all([
        snapshot.append(0, [row, row]),
        snapshot.append(6, [{ ...row, flag: null }]),
    ])
    await assert.rejects(snapshot.execute(read, undefined, ["id", "code", "flag", "amount"]), { reason: "sql_invalid" })
    // The second row collides with the later page. The first must not survive rollback.
    await assert.rejects(snapshot.append(5, [row, row]))
    assert.deepEqual(await snapshot.execute(read, undefined, ["code", "id", "flag", "amount"]), [
        { code: "001", id: 1, flag: 1, amount: 2.3 },
        { code: "001", id: 1, flag: 1, amount: 2.3 },
        { code: "001", id: 1, flag: null, amount: 2.3 },
    ])
    const pending = snapshot.execute({ ...read, parameters: [6] })
    snapshot.dispose()
    assert.equal((await pending).length, 1)
    await assert.rejects(snapshot.execute(read), { code: "unavailable" })
    await snapshots.close()
    assert.deepEqual(readdirSync(apiCacheDir), [])
    assert.throws(() => snapshots.create(fields))
})

test("SQLite connections reject API files, directory aliases and hard links. Recovery skips live instances", async t => {
    const { snapshots, storage, dataDir, apiCacheDir, snapshotsDir } = fixture(t)
    const snapshot = snapshots.create(fields)
    await snapshot.append(0, [])
    const stage = join(apiCacheDir, readdirSync(apiCacheDir)[0]!)
    const name = readdirSync(stage).find(file => file.endsWith(".sqlite"))!
    const path = join(stage, name)
    const stale = join(apiCacheDir, randomUUID() + ".stage")
    mkdirSync(stale)
    const second = new ApiSnapshots(storage)
    second.recover()
    await second.close()
    assert.ok(existsSync(path))
    assert.ok(!existsSync(stale))
    const alias = join(dataDir, "junction")
    symlinkSync(stage, alias, process.platform === "win32" ? "junction" : "dir")
    const hard = join(dataDir, "copied.sqlite")
    linkSync(path, hard)
    const id = randomUUID()
    mkdirSync(snapshotsDir)
    const imported = join(snapshotsDir, id + ".sqlite")
    linkSync(path, imported)
    for (const candidate of [path, join(alias, name), hard]) {
        assert.throws(() => resolveDatasourcePath({ id, name: "other", engine: "sqlite", config: { path: candidate } }, storage))
    }
    assert.throws(() => resolveDatasourcePath({ id, name: "file", engine: "file", config: {} }, storage))
    unlinkSync(hard)
    unlinkSync(imported)
    assert.deepEqual(await snapshot.execute(read), [])
    snapshot.dispose()
    assert.ok(!existsSync(path))
})
