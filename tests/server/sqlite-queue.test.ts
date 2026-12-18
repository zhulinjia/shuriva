import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { copyFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { test } from "node:test"
import { SourceAccess } from "../../server/datasources/adapters/source-access.js"
import { SqliteQueue } from "../../server/datasources/adapters/sqlite-queue.js"
import { fileDatasourcePath } from "../../server/datasources/files/snapshot.js"
import { createFixture } from "./fixture.js"
import { hasExited, nextSqliteProcess } from "./fixtures/sqlite-process.js"

function occupySlots(queue: SqliteQueue) {
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    const running = Array.from({ length: 4 }, () => queue.run(() => pending))
    return { running, finish }
}

const interrupted = { code: "unavailable", reason: "query_interrupted" }

test("SQLite accepts a full workspace, limits its backlog and reuses slots in FIFO order after failures", async () => {
    const queue = new SqliteQueue()
    const { running, finish } = occupySlots(queue)
    const started: number[] = []
    const queued = Array.from({ length: 40 }, (_, i) => queue.run(() => {
        started.push(i)
        if (i === 0) throw new Error("invalid path")
        return Promise.resolve(i)
    }))
    const results = Promise.allSettled(queued)
    await assert.rejects(queue.run(async () => 41), { code: "rate_limited" })
    assert.deepEqual(started, [])
    finish()
    await Promise.all(running)
    const settled = await results
    assert.equal(settled[0]?.status, "rejected")
    assert.equal(settled.filter((item) => item.status === "fulfilled").length, 39)
    assert.deepEqual(started, Array.from({ length: 40 }, (_, i) => i))
    await queue.close()
})

test("cancelled and timed-out waiters never start or consume capacity", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const queue = new SqliteQueue()
    const { running, finish } = occupySlots(queue)
    const controller = new AbortController()
    const operation = t.mock.fn(async () => "ok")
    const cancelled = assert.rejects(queue.run(operation, controller.signal), interrupted)
    controller.abort()
    await cancelled
    await assert.rejects(queue.run(operation, controller.signal), interrupted)
    const expired = assert.rejects(queue.run(operation), interrupted)
    t.mock.timers.tick(15_000)
    await expired
    const next = queue.run(operation)
    finish()
    assert.equal(await next, "ok")
    await Promise.all(running)
    assert.equal(operation.mock.callCount(), 1)
    await queue.close()
})

test("closing between slot handoff and execution prevents stale work", async (t) => {
    const queue = new SqliteQueue()
    const { running, finish } = occupySlots(queue)
    const operation = t.mock.fn(async () => "unexpected")
    const skipped = assert.rejects(queue.run(operation), interrupted)
    finish()
    await Promise.resolve()
    const closing = queue.close()
    await Promise.all([...running, skipped, closing])
    assert.equal(operation.mock.callCount(), 0)
})

test("SQLite and managed files have independent slots for schema and query workers, drained on release and shutdown", async (t) => {
    const { storage, createSqliteFile } = await createFixture(t)
    const access = new SourceAccess(storage)
    const sqlite = { id: randomUUID(), name: "A", engine: "sqlite" as const, config: { path: createSqliteFile("A", ["one"]) } }
    const file = { id: randomUUID(), name: "B", engine: "file" as const, config: {} }
    const path = fileDatasourcePath(storage, file.id)
    mkdirSync(dirname(path), { recursive: true })
    copyFileSync(createSqliteFile("B", ["two"]), path)
    const query = { sql: "SELECT name FROM records", parameters: [] }
    const work = [sqlite, file].map((source) => {
        const running = Promise.all([
            access.describe(source),
            access.execute(source, query),
            access.describe(source),
            access.execute(source, query),
        ])
        const skipped = Promise.all([
            assert.rejects(access.execute(source, query), interrupted),
            assert.rejects(access.describe(source), interrupted),
        ])
        return { running, skipped }
    })
    const release = access.release(sqlite.id)
    assert.equal(access.release(sqlite.id), release)
    const closing = access.close()
    const [results] = await Promise.all([Promise.all(work.map((job) => job.running)), release, closing, ...work.map((job) => job.skipped)])
    assert.deepEqual(results.map(([schema, rows]) => [schema.tables[0]?.name, rows[0]?.name]), [["records", "one"], ["records", "two"]])
    await assert.rejects(access.describe(file), { code: "unavailable" })
})

test("source release waits for actual SQLite worker exit on success, failure, cancellation and timeout", { timeout: 15_000 }, async (t) => {
    const { storage, createSqliteFile } = await createFixture(t)
    const access = new SourceAccess(storage)
    const source = { id: randomUUID(), name: "A", engine: "sqlite" as const, config: { path: createSqliteFile("A", ["one"]) } }
    for (const outcome of ["cancel", "timeout", "success", "failure"]) {
        if (outcome === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] })
        const controller = new AbortController()
        const launched = nextSqliteProcess(t, "sqlite")
        const sql = outcome === "failure" ? "SELECT name FROM missing" : "SELECT name FROM records"
        const query = access.execute(source, { sql, parameters: [] }, controller.signal)
        const result = outcome === "success" ? query : assert.rejects(query, /SQLite operation failed/)
        const worker = await launched
        try {
            if (outcome === "cancel") controller.abort()
            if (outcome === "timeout") t.mock.timers.tick(7_000)
            await Promise.all([result, access.release(source.id)])
            assert.ok(hasExited(worker), outcome)
        } finally {
            if (!hasExited(worker)) {
                const exited = once(worker, "exit")
                worker.kill()
                await exited
            }
            if (outcome === "timeout") t.mock.timers.reset()
        }
    }
    await access.close()
})
