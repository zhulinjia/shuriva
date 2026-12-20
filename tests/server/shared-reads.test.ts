import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { createApplication } from "../../server/application.js"
import { SavedQueries } from "../../server/workspaces/saved-queries.js"
import { SharedReads } from "../../server/workspaces/shared-reads.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"
import { onNextSqliteProcess } from "./fixtures/sqlite-process.js"

test("36 simultaneous saved counts share one full document read, schema read and SQLite execution", async (t) => {
    const { storage, createSource, login, createSqliteFile } = await createFixture(t)
    const id = await createSource(await login(), "Orders", createSqliteFile("open", ["one", "two"]))
    const { sources } = createApplication(storage)
    const store = new WorkspaceStore(storage)
    const reads = new SavedQueries(store, sources)
    const document = workspaceDocumentSchema.parse({
        ...documentFor(id), version: 2,
        components: Array.from({ length: 36 }, (_, i) => ({ id: "c" + i, queryId: "records", type: "count", title: "Total" })),
    })
    const saved = store.write(() => store.create(document))
    const full = t.mock.method(store, "requireWorkspace")
    const metadata = t.mock.method(sources, "describe")
    const executions = t.mock.method(sources, "execute")
    const counts = () => [full, metadata, executions].map((method) => method.mock.callCount())
    const run = (card: string, sessionScope?: string) => reads.run(saved.id, 1, card, {}, { sessionScope })
    try {
        const results = await Promise.all(document.components.map((card) => run(card.id, "same")))
        for (const result of results) assert.deepEqual(result.rows, [{ count: 2 }])
        assert.deepEqual(counts(), [1, 1, 1])
        await Promise.all([run("c0", "same"), run("c1", "other")])
        assert.deepEqual(counts(), [3, 3, 3])
        await Promise.all([run("c0"), run("c1")])
        assert.deepEqual([full.mock.callCount(), executions.mock.callCount()], [5, 5])
        const pending = run("c0", "same")
        store.update(saved.id, 1, document)
        await assert.rejects(run("c1", "same"), { reason: "workspace_revision_conflict" })
        await assert.rejects(pending, { reason: "workspace_revision_conflict" })
    } finally {
        await sources.close()
    }
})

test("component query drops rows if the workspace is updated or removed during the SQLite read", async (t) => {
    const { app, storage, createSource, createSqliteFile, login } = await createFixture(t)
    const cookie = await login()
    const id = await createSource(cookie, "History", createSqliteFile("open", ["historical value"]))
    const store = new WorkspaceStore(storage)
    const saved = store.create(workspaceDocumentSchema.parse(documentFor(id)))
    const url = `/api/workspaces/${saved.id}/query`
    let revision = saved.revision
    const get = () => app.inject({ method: "POST", url, headers: { ...WRITE_HEADERS, cookie }, payload: { revision, componentId: "table" } })
    async function changeDuringRead(change: () => void) {
        // The schema worker starts after the document has been read, before the rows are available.
        let changed = false
        function onWorker() {
            change()
            changed = true
        }
        const stop = onNextSqliteProcess("sqlite", onWorker)
        try {
            const response = await get()
            assert.ok(changed)
            assert.equal(response.statusCode, 409)
            assert.equal(response.json().code, "workspace_revision_conflict")
            assert.equal("rows" in response.json(), false)
            assert.ok(!response.body.includes("historical value"))
        } finally {
            stop()
        }
    }
    await changeDuringRead(() => store.update(saved.id, 1, { ...saved.document, title: "Updated" }))
    revision++
    const current = await get()
    assert.equal(current.statusCode, 200)
    assert.deepEqual(current.json(), { rows: [{ id: 1, name: "historical value", status: "open" }] })
    await changeDuringRead(() => store.remove(saved.id, 2))
    assert.equal((await get()).statusCode, 404)
})

test("leaving a shared read cancels just that reader until the last one leaves", async () => {
    const signals: AbortSignal[] = []
    const source = new SharedReads({
        getPublic: (id) => ({ id, name: "Orders", engine: "sqlite" }),
        describe: async (_, signal) => {
            assert.ok(signal)
            signals.push(signal)
            await new Promise<void>((resolve, reject) => {
                signal.addEventListener("abort", () => reject(signal.reason), { once: true })
                setImmediate(resolve)
            })
            return { tables: [], preferences: emptyDatasourcePreferences(), warnings: [] }
        },
        execute: async () => [],
    })
    const first = new AbortController()
    const a = source.describe("a", first.signal)
    const b = source.describe("a")
    first.abort()
    await assert.rejects(a, { name: "AbortError" })
    await b
    assert.equal(signals.length, 1)
    assert.equal(signals[0]!.aborted, false)
    const last = new AbortController()
    const pending = source.describe("a", last.signal)
    last.abort()
    await assert.rejects(pending, { name: "AbortError" })
    assert.equal(signals[1]!.aborted, true)
    await source.describe("a")
    assert.equal(signals.length, 3)
})

test("pending reads for a rolling period expire at the server's calendar boundary", async t => {
    const id = randomUUID()
    const query = workspaceDocumentSchema.parse(documentFor(id)).queries[0]!
    const schema = { preferences: emptyDatasourcePreferences(), tables: [], warnings: [] }
    const options = { prepared: { id, schema }, period: { field: "paid_at", range: { type: "calendar", unit: "day" } as const } }
    let calls = 0
    const sources = new SharedReads({
        getPublic: key => ({ id: key, name: "Orders", engine: "sqlite" }),
        describe: async () => schema,
        execute: async () => [{ count: ++calls }],
    })
    t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 20, 23, 59, 59) })
    const before = sources.execute(query, "count", options)
    t.mock.timers.tick(1_000)
    const after = sources.execute(query, "count", options)
    assert.deepEqual(await Promise.all([before, after]), [[{ count: 1 }], [{ count: 2 }]])
    const precise = { ...options, period: { field: "paid_at", range: { type: "rolling", unit: "hour", count: 24 } as const } }
    const instant = Date.now()
    const reads = [instant, instant, instant + 1].map(evaluatedAt => sources.execute(query, "count", { ...precise, evaluatedAt }))
    assert.deepEqual(await Promise.all(reads), [[{ count: 3 }], [{ count: 3 }], [{ count: 4 }]])
    const chart = { anchor: instant, range: precise.period.range, compare: "previous" as const }
    const windows = [chart, chart, { ...chart, anchor: instant - 1 }, { ...chart, compare: "year" as const },
        { ...chart, clip: { from: "2026-12-20", to: "2026-12-20" } }]
    const results = await Promise.all(windows.map((input, index) => sources.execute(query, "rows", {
        prepared: options.prepared, chart: input, evaluatedAt: instant + index,
    })))
    assert.deepEqual(results.map(rows => rows[0]?.count), [5, 5, 6, 7, 8])
})

test("different plans, paging flags, identities and managed snapshots never reuse results", async () => {
    const id = randomUUID()
    const base = workspaceDocumentSchema.parse(documentFor(id)).queries[0]!
    let calls = 0
    const sources = new SharedReads({
        getPublic: (key) => ({ id: key, name: "Orders", engine: key === id ? "sqlite" : "file" }),
        describe: async () => ({ preferences: emptyDatasourcePreferences(), tables: [], warnings: [] }),
        execute: async () => [{ request: ++calls }],
    })
    const file = { ...base, datasourceId: randomUUID() }
    const results = await Promise.all([
        sources.execute(base), sources.execute(base), sources.execute(base, "count"),
        sources.execute(base, "rows", { pageInfo: true }), sources.execute({ ...base, offset: 2 }),
        sources.execute(base, "rows", { rowIdentity: { field: "id", value: 1 } }),
        sources.execute(base, "rows", { rowIdentity: { field: "id", value: "1" } }),
        sources.execute(file), sources.execute(file),
    ])
    assert.equal(calls, 8)
    assert.deepEqual(results[0], results[1])
    assert.equal(new Set(results.map(([row]) => row!.request)).size, 8)
})
