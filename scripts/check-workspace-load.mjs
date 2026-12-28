import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate } from "node:timers/promises"
import Database from "better-sqlite3"
import { createApplication } from "../dist-server/server/application.js"
import { createStorage } from "../dist-server/server/storage.js"
import { workspaceDocumentSchema } from "../dist-server/shared/schemas/workspace.js"
import { capacityCheck, observeJobs } from "./workspace-capacity.mjs"

const mode = process.argv[2]
assert.ok([undefined, "--capacity", "--soak"].includes(mode) && process.argv.length <= 3, "Unknown load scenario")
const rowsPerSource = mode ? 1_000_000 : 100_000
const pageSize = 50
const cards = Array.from({ length: 36 }, (_, i) => ({ id: "c" + i, queryId: "a", type: "count", title: "Total" }))

async function seed(directory, sources, name) {
    const path = join(directory, name + ".sqlite")
    const db = new Database(path)
    try {
        db.exec("CREATE TABLE records (id INTEGER PRIMARY KEY, origin TEXT NOT NULL, state TEXT NOT NULL)")
        db.prepare(`WITH RECURSIVE seq(id) AS (VALUES(1) UNION ALL SELECT id + 1 FROM seq WHERE id < ?)
            INSERT INTO records SELECT id, ?, CASE WHEN id % 2 = 0 THEN 'open' ELSE 'closed' END FROM seq`)
            .run(rowsPerSource, name)
    } finally {
        db.close()
    }
    const source = await sources.create({ name, engine: "sqlite", config: { path } })
    const { preferences } = await sources.describe(source.id)
    await sources.updateMetadata(source.id, {
        ...preferences,
        access: { version: 3, tables: [{ name: "records", columns: ["id", "origin", "state"].map(name => ({ name, allowAiValues: false, permissionOrigin: "auto" })) }] },
    })
    return source
}

function documentFor(sources) {
    return workspaceDocumentSchema.parse({
        version: 2,
        title: "SQLite load check",
        queries: sources.map(({ id, name }) => ({
            id: name, datasourceId: id, table: "records", fields: ["id", "origin", "state"], limit: pageSize,
            operation: { id: "data.query", version: 2 }, sql: "SELECT id, origin, state FROM records", identity: "id",
        })),
        components: [
            ...cards,
            ...sources.map(({ name }) => ({
                type: "table", id: "table_" + name, queryId: name, title: name,
                controls: [{ id: "state", field: "state", operator: "eq", valueType: "text", label: "State" }],
            })),
        ],
    })
}

async function checkPage(read, origin, state, direction, offset) {
    const result = await read("table_" + origin, { controls: { state }, orderBy: { field: "id", direction }, offset })
    const odd = state === "closed" ? 1 : 0
    const rows = Array.from({ length: pageSize }, (_, i) => {
        const index = offset + i
        const id = direction === "asc" ? 2 * (index + 1) - odd : rowsPerSource - 2 * index - odd
        return { id, origin, state }
    })
    assert.deepEqual(result, { rows, hasMore: offset + pageSize < rowsPerSource / 2 })
}

// Only the compiled SQLite adapter starts processes in these batches. Count exits as well as starts.
async function measure(batch, run) {
    let started = 0
    let active = 0
    let peak = 0
    function onWorker(worker) {
        started++
        peak = Math.max(peak, ++active)
        worker.once("exit", () => { active-- })
    }
    const start = performance.now()
    const stop = observeJobs(onWorker)
    try {
        await run()
    } finally {
        stop()
    }
    const elapsedMs = Math.round(performance.now() - start)
    assert.equal(active, 0, batch + " left workers running")
    await setImmediate()
    globalThis.gc()
    const { heapUsed, rss } = process.memoryUsage()
    const mib = (bytes) => Number((bytes / 2 ** 20).toFixed(2))
    console.log(JSON.stringify({ batch, elapsedMs, started, peak, heapMiB: mib(heapUsed), rssMiB: mib(rss) }))
    return { started, peak }
}

async function checkQueue(sources, a, b) {
    // Submit all requests in one turn, before any worker can release its slot.
    const running = Array.from({ length: 4 }, () => sources.describe(a.id))
    const controllers = Array.from({ length: 40 }, () => new AbortController())
    const waiting = controllers.map(({ signal }) =>
        assert.rejects(sources.describe(a.id, signal), { code: "unavailable", reason: "query_interrupted" }),
    )
    const overflow = assert.rejects(sources.describe(a.id), { code: "rate_limited" })
    const isolated = sources.describe(b.id)
    for (const controller of controllers) controller.abort()
    const [schema] = await Promise.all([isolated, ...running, ...waiting, overflow])
    assert.equal(schema.tables[0].name, "records")
}

async function checkLoad(directory, application, storage) {
    const { sources, workspaces } = application
    const a = await seed(directory, sources, "a")
    const b = await seed(directory, sources, "b")
    const saved = await workspaces.create(documentFor([a, b]))
    const read = (id, params) => workspaces.queryResult(saved.id, saved.revision, id, params, { sessionScope: "load", pageInfo: true })
    if (mode) return capacityCheck({ directory, application, storage, saved, read, checkPage, rowsPerSource, soak: mode === "--soak" })

    const shared = await measure("36 shared counts", async () => {
        const results = await Promise.all(cards.map(({ id }) => read(id)))
        for (const result of results) assert.deepEqual(result.rows, [{ count: rowsPerSource }])
    })
    assert.deepEqual(shared, { started: 3, peak: 1 }) // Schema, prepare, count.

    for (let round = 1; round <= 4; round++) {
        const mixed = await measure("12 filtered pages, round " + round, async () => {
            const pages = []
            for (const offset of [0, round * 5_000, rowsPerSource / 2 - pageSize]) {
                for (const state of ["open", "closed"]) {
                    for (const direction of ["asc", "desc"]) pages.push(checkPage(read, "a", state, direction, offset))
                }
            }
            await Promise.all(pages)
        })
        assert.deepEqual(mixed, { started: 25, peak: 4 }) // Shared schema and twelve prepare/execute pairs.
    }

    const pressure = await measure("4 active, 40 cancelled, 1 rejected, 1 independent", () => checkQueue(sources, a, b))
    assert.deepEqual(pressure, { started: 5, peak: 5 })

    await measure("recovery across two sources", async () => {
        const [count] = await Promise.all([
            read(cards[0].id),
            checkPage(read, "a", "open", "desc", 0),
            checkPage(read, "b", "open", "desc", 0),
        ])
        assert.deepEqual(count.rows, [{ count: rowsPerSource }])
    })
}

assert.equal(typeof globalThis.gc, "function", "Run node --expose-gc scripts/check-workspace-load.mjs")
const directory = mkdtempSync(join(tmpdir(), "shuriva-load-"))
try {
    const storage = createStorage(join(directory, "app"))
    try {
        const application = createApplication(storage)
        try {
            await checkLoad(directory, application, storage)
        } finally {
            await application.close()
        }
    } finally {
        storage.close()
    }
} finally {
    rmSync(directory, { recursive: true, force: true })
}
