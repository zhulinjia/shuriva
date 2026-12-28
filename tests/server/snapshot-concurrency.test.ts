import { testAccess } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readdirSync } from "node:fs"
import { test, type TestContext } from "node:test"
import type { ChildProcess } from "node:child_process"
import { createApplication } from "../../server/application.js"
import { DatasourceCatalog } from "../../server/datasources/catalog.js"
import { parseFiles } from "../../server/datasources/files/parser.js"
import Database from "better-sqlite3"
import { FileSnapshots, fileDatasourcePath } from "../../server/datasources/files/snapshot.js"
import { ServiceError } from "../../server/errors.js"
import { storagePaths } from "../../server/storage-paths.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"
import { hasExited, nextSqliteProcess, observeSqliteProcesses, onNextSqliteProcess } from "./fixtures/sqlite-process.js"

const input = {
    name: "Sales",
    files: [
        { name: "orders.csv", content: Buffer.from("customer\n1\n2\n").toString("base64") },
        { name: "customers.csv", content: Buffer.from("id\n1\n").toString("base64") },
    ],
    tables: ["orders", "customers"].map((table, fileIndex) => ({ fileIndex, sheet: table, table, mode: "add" as const })),
}
const relation = { fromTable: "orders", toTable: "customers", mappings: [{ from: "customer", to: "id" }] }
const limited = (error: unknown) => error instanceof ServiceError && error.code === "rate_limited"
const unavailable = (error: unknown) => error instanceof ServiceError && error.code === "unavailable"

function observeWorkers(t: TestContext) {
    const state = { started: [] as ChildProcess[], active: 0, peak: 0 }
    t.after(observeSqliteProcesses("snapshot", worker => {
        state.started.push(worker)
        state.active++
        state.peak = Math.max(state.peak, state.active)
        worker.once("exit", () => { state.active-- })
    }))
    return state
}

async function createSnapshots(t: TestContext) {
    const { storage } = await createFixture(t)
    const catalog = new DatasourceCatalog(storage)
    const snapshots = new FileSnapshots(storage, catalog)
    const { tables } = await parseFiles(input.files, false)
    const id = randomUUID()
    const initial = await snapshots.prepare(id, tables, input.tables, 0, [])
    try {
        catalog.write(() => {
            initial.publish()
            catalog.insert({ id, name: input.name, engine: "file", config: {} })
        })
    } finally {
        initial.discard()
    }
    const directory = storagePaths(storage.dataDir).snapshotsDir
    const stages = () => readdirSync(directory).filter((name) => name.endsWith(".stage"))
    return { snapshots, tables, id, stages }
}

test("snapshot preparation, preview and validation share two slots across files and reject overflow without queuing", async (t) => {
    const { snapshots, tables, id, stages } = await createSnapshots(t)
    const workers = observeWorkers(t)
    async function prepare() {
        const staged = await snapshots.prepare(randomUUID(), tables, input.tables, 0, [])
        staged.discard()
    }
    const running = Promise.all([prepare(), snapshots.validateRelations(id, [relation])])
    const overflow = Promise.all([
        assert.rejects(snapshots.previewRelation(id, relation), limited),
        assert.rejects(snapshots.validateRelations(id, [relation]), limited),
        assert.rejects(prepare(), limited),
    ]).then(() => workers.started.length - workers.active)
    const [, exitedAtRejection] = await Promise.all([running, overflow])
    assert.equal(exitedAtRejection, 0)
    assert.equal(workers.peak, 2)
    assert.equal(workers.started.length, 2)
    assert.equal(workers.active, 0)
    assert.deepEqual(stages(), [])
    await snapshots.close()
})

test("snapshot failures and timeouts wait for worker exit, discard staging and restore both slots", async (t) => {
    const { snapshots, tables, id, stages } = await createSnapshots(t)
    const workers = observeWorkers(t)
    await assert.rejects(snapshots.prepare(id, tables, input.tables, 1, []), { code: "conflict" })
    assert.equal(workers.active, 0)
    assert.deepEqual(stages(), [])
    t.mock.timers.enable({ apis: ["setTimeout"] })
    try {
        const started = nextSqliteProcess(t, "snapshot")
        const timedOut = assert.rejects(snapshots.prepare(randomUUID(), tables, input.tables, 0, []), {
            code: "unavailable", message: "文件处理超时，请稍后重试。",
        })
        await started
        t.mock.timers.tick(30_000)
        await timedOut
        assert.equal(workers.active, 0)
        assert.deepEqual(stages(), [])
    } finally {
        t.mock.timers.reset()
    }
    const [stats] = await Promise.all([snapshots.previewRelation(id, relation), snapshots.validateRelations(id, [relation])])
    assert.equal(stats.matchedRows, 1)
    assert.equal(workers.active, 0)
    assert.equal(workers.started.length, 4)
    await snapshots.close()
    await assert.rejects(snapshots.prepare(randomUUID(), tables, input.tables, 0, []), unavailable)
    await assert.rejects(snapshots.validateRelations(id, [relation]), unavailable)
    assert.deepEqual(stages(), [])
    assert.equal(workers.started.length, 4)
})

test("application shutdown drains snapshot workers and leaves other instances independent", async (t) => {
    const { storage } = await createFixture(t)
    const first = createApplication(storage)
    const { id } = await first.fileImports.create(input)
    const snapshot = await first.sources.describe(id)
    await first.sources.updateMetadata(id, { ...snapshot.preferences, access: testAccess(snapshot.tables) })
    const second = createApplication(storage)
    const workers = observeWorkers(t)
    const preview = () => first.sources.previewRelation(id, relation)
    const running = Promise.all([preview(), preview()])
    const overflow = assert.rejects(preview(), limited)
    const independent = second.sources.previewRelation(id, relation)
    const shutdown = first.sources.close().then(() => workers.started.slice(0, 2).map(hasExited))
    const [exited, results, other] = await Promise.all([shutdown, running, independent, overflow, assert.rejects(preview(), unavailable)])
    assert.deepEqual(exited, [true, true])
    assert.equal(workers.peak, 3)
    assert.deepEqual(results.map((result) => result.matchedRows), [1, 1])
    assert.equal(other.matchedRows, 1)
    await assert.rejects(preview(), unavailable)
    assert.equal((await second.sources.previewRelation(id, relation)).matchedRows, 1)
    assert.equal(workers.active, 0)
    assert.equal(workers.started.length, 4)
    await second.sources.close()
})

async function relationPreview(t: TestContext) {
    const { app, storage, login } = await createFixture(t)
    const headers = { ...WRITE_HEADERS, cookie: await login() }
    const created = await app.inject({ method: "POST", url: "/api/file-import", headers, payload: input })
    assert.equal(created.statusCode, 201, created.body)
    const { id } = created.json<{ id: string }>()
    const endpoint = "/api/datasources/" + id
    const schema = (await app.inject({ method: "GET", headers, url: endpoint + "/schema" })).json()
    const granted = await app.inject({ method: "PUT", headers, url: endpoint + "/metadata", payload: { ...schema.preferences, access: testAccess(schema.tables), expectedFileRevision: schema.fileRevision } })
    assert.equal(granted.statusCode, 200, granted.body)
    const url = endpoint + "/file-relations/preview"
    const preview = () => app.inject({ method: "POST", url, headers, payload: relation })
    return { preview, storage, id }
}

test("a locked snapshot rejects a synchronous revision check without waiting for SQLite's busy timeout", async t => {
    const { preview, storage, id } = await relationPreview(t)
    const db = new Database(fileDatasourcePath(storage, id), { fileMustExist: true })
    const workers = observeWorkers(t)
    try {
        db.exec("BEGIN EXCLUSIVE")
        const start = performance.now()
        const response = await preview()
        const elapsed = performance.now() - start
        assert.equal(response.statusCode, 503, response.body)
        assert.equal(response.json().code, "unavailable")
        assert.ok(elapsed < 2_000, `Waiting for the snapshot lock blocked the request for ${elapsed} ms`)
        assert.equal(workers.started.length, 0)
    } finally {
        db.close()
    }
    assert.equal((await preview()).json().matchedRows, 1)
})

test("a snapshot process exit or IPC failure returns a retryable response without leaking file details", async t => {
    const { preview } = await relationPreview(t)
    const workers = observeWorkers(t)
    for (const fault of ["exit", "disconnect"]) {
        const stop = onNextSqliteProcess("snapshot", worker => {
            if (fault === "exit") worker.kill("SIGKILL")
            else worker.disconnect()
        })
        try {
            const response = await preview()
            assert.equal(response.statusCode, 503, response.body)
            assert.equal(response.json().code, "unavailable")
            assert.doesNotMatch(response.body, /sqlite|worker|\bipc\b|matchedRows|duplicateExamples/i)
            assert.equal(workers.active, 0)
        } finally {
            stop()
        }
        assert.equal((await preview()).json().matchedRows, 1)
    }
    assert.equal(workers.started.length, 4)
})

test("relation previews never return statistics from a replaced or unregistered snapshot", async (t) => {
    const { preview, storage, id } = await relationPreview(t)
    async function changeBeforeReply(change: () => void) {
        // Race the response after SQLite has released the old file, without sleeping.
        const stop = onNextSqliteProcess("snapshot", worker => worker.prependOnceListener("exit", change))
        try {
            const response = await preview()
            assert.equal(response.statusCode, 409, response.body)
            assert.equal(response.json().code, "file_source_changed")
            assert.equal("matchedRows" in response.json(), false)
            assert.equal("duplicateExamples" in response.json(), false)
        } finally {
            stop()
        }
    }
    await changeBeforeReply(() => {
        const db = new Database(fileDatasourcePath(storage, id))
        try {
            db.exec("DELETE FROM customers; PRAGMA user_version = 2")
        } finally {
            db.close()
        }
    })
    assert.equal((await preview()).json().matchedRows, 0)
    await changeBeforeReply(() => new DatasourceCatalog(storage).remove(id))
})
