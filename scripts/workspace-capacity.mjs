import assert from "node:assert/strict"
import { join } from "node:path"
import { monitorEventLoopDelay } from "node:perf_hooks"
import { channel } from "node:diagnostics_channel"
import { setTimeout as delay } from "node:timers/promises"
import Database from "better-sqlite3"
import { prepareSources } from "../dist-server/server/ai/generation-sources.js"
import { WorkspaceStore } from "../dist-server/server/workspaces/store.js"
import { workspaceSummaryListSchema } from "../dist-server/shared/schemas/workspace-summary.js"

const mib = n => Math.round(n / 1048576)
const hour = 3600000
const maxHeapGrowth = 48
const maxResidentGrowth = 256

export function observeJobs(observe) {
    const events = channel("child_process")
    const onStart = ({ process }) => process.once("spawn", () => observe(process))
    events.subscribe(onStart)
    return () => events.unsubscribe(onStart)
}

async function checkCatalog(directory, sources) {
    const path = join(directory, "catalog.sqlite")
    const db = new Database(path)
    try {
        const fields = Array.from({ length: 20 }, (_, i) => "f" + i + " TEXT").join(",")
        db.transaction(() => {
            for (let i = 0; i < 500; i++) db.exec(`CREATE TABLE table_${i} (${fields})`)
        })()
    } finally { db.close() }
    const source = await sources.create({ name: "catalog", engine: "sqlite", config: { path } })
    const start = performance.now()
    const scope = await prepareSources(sources, new Set([source.id]), AbortSignal.timeout(30000))
    assert.equal(scope.toolSources()[0].tables.length, 500)
    assert.equal(scope.getDataset(source.id, "table_499").columns[19].name, "f19")
    assert.equal(scope.warnings.length, 0)
    console.log(JSON.stringify({ tables: 500, fields: 10000, catalogMs: Math.round(performance.now() - start) }))
}

async function checkDirectory(workspaces, { id, revision }, storage) {
    // Exercise a real copy, then seed the directory from that validated document.
    // This measures 500 stored summaries without repeating identical source preflights.
    const copy = await workspaces.duplicate(id, { title: "Workspace 1", revision }, false, () => {})
    const store = new WorkspaceStore(storage)
    for (let i = 2; i < 500; i++) store.create({ ...copy.document, title: "Workspace " + i })
    const start = performance.now()
    const rows = workspaceSummaryListSchema.parse(workspaces.summaries())
    assert.equal(rows.length, 500)
    assert.ok(rows.every(row => !row.unavailable && !("document" in row)))
    const listMs = Math.round(performance.now() - start)
    console.log(JSON.stringify({ workspaces: rows.length, listMs }))
    assert.ok(listMs < 5000, "Workspace catalog exceeded five seconds")
}

// Force a real schema change in one isolated file. Restore it even when a check fails.
async function interruption({ directory, read, checkPage }) {
    const db = new Database(join(directory, "a.sqlite"))
    try {
        db.exec("ALTER TABLE records RENAME TO old_records")
        try {
            await Promise.all([
                // The configured table no longer exists. Its explicit grant must fail closed.
                assert.rejects(read("table_a"), { code: "forbidden" }),
                checkPage(read, "b", "closed", "asc", 0),
            ])
        } finally { db.exec("ALTER TABLE old_records RENAME TO records") }
    } finally { db.close() }
    await checkPage(read, "a", "closed", "asc", 0)
}

async function refresh({ read, checkPage, rowsPerSource }, round) {
    const start = performance.now()
    const counts = Array.from({ length: 36 }, (_, i) => read("c" + i))
    const pages = ["a", "b"].flatMap(source => ["asc", "desc"].map(direction =>
        checkPage(read, source, round % 2 ? "closed" : "open", direction, (round % 5) * 5000)))
    const results = await Promise.all([...counts, ...pages])
    for (const value of results.slice(0, counts.length)) assert.deepEqual(value.rows, [{ count: rowsPerSource }])
    return Math.round(performance.now() - start)
}

function sample() {
    globalThis.gc()
    const { heapUsed, rss } = process.memoryUsage()
    return { heapMiB: mib(heapUsed), rssMiB: mib(rss) }
}

export async function capacityCheck(input) {
    const { application, saved, directory, mode } = input
    const short = mode === "--short-soak"
    const soak = short || mode === "--soak"
    await checkCatalog(directory, application.sources)
    await checkDirectory(application.workspaces, saved, input.storage)
    await interruption(input)
    await refresh(input, 0)
    const baseline = sample()
    const lag = monitorEventLoopDelay({ resolution: 20 })
    const times = []
    let active = 0
    let peak = 0
    const observe = worker => {
        peak = Math.max(peak, ++active)
        worker.once("exit", () => { active-- })
    }
    const stop = observeJobs(observe)
    lag.enable()
    const start = performance.now()
    const duration = short ? 5 * 60_000 : 72 * hour
    if (short) console.log(JSON.stringify({ sample: "short", duration, baseline }))
    let previous = start
    try {
        for (let round = 1; ; round++) {
            const time = await refresh(input, round)
            const currentTime = performance.now()
            if (soak) assert.ok(currentTime - previous < 60000, "Interrupted soak interval")
            previous = currentTime
            times.push(time)
            assert.equal(active, 0, "Refresh leaked workers")
            assert.ok(peak <= 8 && peak > 0)
            const elapsed = performance.now() - start
            const done = soak ? elapsed >= duration : round >= 8
            if (short || done || round === 1 || round % 10 === 0) {
                const current = sample()
                const eventLoopP99 = Math.round(lag.percentile(99) / 1e6)
                console.log(JSON.stringify({ soak, ...(short && { sample: "short", active }), round,
                    elapsedSeconds: Math.round(elapsed / 1000), peak, time, eventLoopP99, ...current }))
                assert.ok(current.heapMiB - baseline.heapMiB < maxHeapGrowth, "Retained heap growth over limit")
                assert.ok(current.rssMiB - baseline.rssMiB < maxResidentGrowth, "Resident growth over limit")
                lag.reset()
            }
            if (done) break
            if (soak) await delay(30000)
        }
    } finally {
        lag.disable()
        stop()
    }
    times.sort((a, b) => a - b)
    const p95 = times[Math.ceil(times.length * 0.95) - 1]
    console.log(JSON.stringify({ ...(short && { sample: "short" }), rounds: times.length,
        refreshP50Ms: times[Math.ceil(times.length / 2) - 1], refreshP95Ms: p95, maxMs: times.at(-1) }))
    assert.ok(p95 < 10000, "40 concurrent reads took over ten seconds at p95")
}
