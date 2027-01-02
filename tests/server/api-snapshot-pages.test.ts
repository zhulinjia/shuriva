import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { queryOperation, type WorkspaceRuntimeParams } from "../../shared/schemas/workspace-query.js"
import { apiFixture, operation } from "../fixtures/api-origin.js"
import { ApiSnapshots } from "../../server/datasources/api/snapshot.js"
import { ApiPageLoader, type ApiView } from "../../server/datasources/api/page-loader.js"
import { SqliteQueue } from "../../server/datasources/adapters/sqlite-queue.js"
import { ApiTransport } from "../../server/datasources/api/transport.js"
import { ServiceError } from "../../server/errors.js"
import type { ApiOperation } from "../../shared/schemas/api-source.js"

const fields = [
    { key: "name", type: "string", path: ["name"] },
    { key: "amount", type: "integer", path: ["amount"] },
    { key: "paid", type: "boolean", path: ["paid"] },
] satisfies ApiOperation["fields"]
const paged = operation({ fields, inputs: [
    { key: "page", type: "integer" }, { key: "size", type: "integer", choices: ["1", "2", "500"] },
    { key: "category", type: "string" },
], page: { kind: "page", size: "size", position: "page", total: ["total"] } })
const list = ["Z", "001", "Z", "001", "B", "D", "C"].map((name, i) => ({ name, amount: i + 1, paid: i % 2 === 0 }))

async function setup(t: TestContext, op: ApiOperation, respond: Parameters<typeof apiFixture>[1]) {
    const { app, headers, calls, source, save } = await apiFixture(t, respond)
    const { id, revisions } = await save({ ...source, operations: [op] })
    const query = { id: "list", operation: queryOperation, datasourceId: id, api: { revision: revisions.directory },
        table: op.id, fields: ["name", "amount", "paid"], sql: "SELECT name, amount, paid FROM directory", limit: 2 }
    const document = { title: "临时表", version: 3, queries: [query,
        { ...query, id: "sum", sql: "SELECT paid, SUM(amount) AS total FROM directory GROUP BY paid", fields: ["paid", "total"] },
        { ...query, id: "filtered", sql: "SELECT name, amount, paid FROM directory WHERE amount >= :min", parameters: { min: 3 }, limit: 1 },
        { ...query, id: "having", sql: "SELECT SUM(amount) AS c0 FROM directory HAVING c0 > 10", fields: ["c0"], limit: 1 },
    ], components: ["list", "sum", "filtered", "having"].map(id => ({ id, queryId: id, type: "table", title: id }))
        .concat([{ id: "count", queryId: "list", type: "count", title: "count" },
            { id: "details", queryId: "filtered", type: "detail", title: "details" }]) }
    const created = await app.inject({ method: "POST", headers, url: "/api/workspaces", payload: document })
    assert.equal(created.statusCode, 201, created.body)
    assert.equal(calls.length, 0)
    const scope = { kind: "saved", id: created.json().id, revision: created.json().revision }
    const request = (payload: object) => app.inject({ method: "POST", headers, url: "/api/workspaces/api/read",
        payload: { scope, automatic: false, params: { inputs: {} }, ...payload } })
    const read = (componentId: string, runtime: WorkspaceRuntimeParams = {}, refresh = false, inputs = {}, snapshotId?: string) =>
        request({ componentId, params: { inputs }, runtime, refresh, snapshotId })
    async function ok(...args: Parameters<typeof read>) {
        const response = await read(...args)
        assert.equal(response.statusCode, 200, response.body)
        return response.json()
    }
    return { read, ok, calls, request }
}

test("sparse API pages preserve positions, share requests, apply local SQL and refresh atomically", async t => {
    let version = 0
    let failing = false
    const { calls, read, ok } = await setup(t, paged, url => {
        if (failing) return undefined
        const params = new URL(url, "http://localhost").searchParams
        const start = (Number(params.get("page")) - 1) * 2
        return { items: list.slice(start, start + 2).map(row => ({ ...row, amount: row.amount + version })), total: list.length }
    })
    const [a, b] = await Promise.all([ok("list"), ok("list")])
    assert.deepEqual(a.rows, list.slice(0, 2))
    assert.deepEqual(a.rows, b.rows)
    assert.equal(a.more, true)
    assert.equal(calls.length, 1)
    assert.match(calls[0]!, /size=2/)
    assert.equal(a.snapshotId, b.snapshotId)
    assert.ok(a.snapshotId)
    assert.deepEqual((await ok("list", {}, false, {}, a.snapshotId)).rows, a.rows)
    assert.ok((await read("list", { offset: 4 }, false, {}, a.snapshotId)).statusCode >= 400)
    assert.ok((await read("list", {}, false, { category: "other" }, a.snapshotId)).statusCode >= 400)
    assert.equal(calls.length, 1)
    assert.deepEqual((await ok("list", { offset: 4 })).rows, list.slice(4, 6))
    assert.equal(calls.length, 2)
    assert.deepEqual((await ok("list", { offset: 2 })).rows, list.slice(2, 4))
    assert.deepEqual((await ok("list", { table: { pageSize: 1 } })).rows, list.slice(0, 1))
    assert.deepEqual((await ok("filtered", { table: { pageSize: 2 } })).rows, list.slice(2, 4))
    assert.equal(calls.length, 3)
    const first = await ok("list", { table: { pageSize: 1, search: { fields: ["name"], value: "001" } } })
    assert.deepEqual(first.rows, list.slice(1, 2))
    assert.equal(first.more, true)
    assert.equal(first.total, undefined)
    assert.equal(calls.length, 3)
    const sorted = await ok("list", { orderBy: { field: "amount", direction: "desc" } })
    assert.deepEqual(sorted.rows, list.slice(-2).reverse())
    assert.equal(calls.length, 4)
    assert.equal((await ok("filtered", { offset: 4 })).total, 5)
    assert.equal((await ok("filtered", { offset: 9 })).total, 5)
    assert.equal((await ok("filtered")).total, 5)
    assert.equal((await ok("list", { table: { pageSize: 1, search: { fields: ["name"], value: "001" } } })).total, 2)
    assert.deepEqual((await ok("count")).rows, [{ count: 7 }])
    assert.equal(calls.length, 4)
    assert.deepEqual((await ok("sum")).rows, [{ paid: false, total: 12 }, { paid: true, total: 16 }])
    assert.equal(calls.length, 8)
    assert.equal((await ok("list", {}, false, { category: "other" })).loaded, 2)
    assert.equal(calls.length, 9)
    failing = true
    assert.ok((await read("list", {}, true)).statusCode >= 400)
    assert.deepEqual((await ok("list")).rows, a.rows)
    failing = false
    version = 100
    assert.equal((await ok("list", {}, true)).rows[0].amount, 101)
    const saved = calls.length
    assert.ok((await read("list", {}, false, {}, a.snapshotId)).statusCode >= 400)
    assert.equal(calls.length, saved)
    assert.equal((await ok("list", { offset: 2 })).rows[0].amount, 103)
    assert.deepEqual((await ok("having")).rows, [{ c0: 728 }])
})

test("retrying a truncated aggregate rebuilds the snapshot without losing the published page on failure", async t => {
    let broken = true
    const { ok, read, calls } = await setup(t, paged, url => {
        const start = (Number(new URL(url, "http://localhost").searchParams.get("page")) - 1) * 2
        return { items: list.slice(start, start + (broken && start === 2 ? 3 : 2)), total: list.length }
    })
    const first = await ok("list")
    const failure = await read("count")
    assert.equal(failure.statusCode, 502)
    assert.equal(failure.json().code, "api_snapshot_incomplete")
    assert.equal(calls.length, 2)
    assert.equal((await read("count", {}, true)).statusCode, 502)
    assert.deepEqual((await ok("list", {}, false, {}, first.snapshotId)).rows, first.rows)
    assert.equal(calls.length, 4)
    broken = false
    const recovered = await ok("count", {}, true)
    assert.deepEqual(recovered.rows, [{ count: list.length }])
    assert.notEqual(recovered.snapshotId, first.snapshotId)
    assert.equal(recovered.replacedSnapshotId, first.snapshotId)
    const stale = await read("list", {}, false, {}, first.snapshotId)
    assert.equal(stale.statusCode, 400)
    assert.equal(stale.json().code, "api_snapshot_expired")
    assert.equal(calls.length, 8)
})

test("cancelling a queued append preserves prior pages and a shared retry survives one reader leaving", async t => {
    const { ok, calls } = await setup(t, paged, url => {
        const start = url.includes("page=1") ? 0 : 2
        return { items: list.slice(start, start + 2), total: list.length }
    })
    const first = await ok("list")
    const load = ApiPageLoader.prototype.read
    t.mock.method(ApiPageLoader.prototype, "read", async function (this: ApiPageLoader, view: ApiView) {
        const controller = new AbortController()
        const run = SqliteQueue.prototype.run
        // Occupy all four worker slots for one event-loop turn, so the append is still waiting.
        t.mock.method(SqliteQueue.prototype, "run", function (this: SqliteQueue, ...args: Parameters<typeof run>) {
            for (let i = 0; i < 4; i++) void run.call(this, () => new Promise<void>(resolve => setImmediate(resolve)))
            const queued = run.call(this, ...args)
            controller.abort()
            return queued
        }, { times: 1 })
        const next = { ...view, query: { ...view.query, offset: 2 } }
        await assert.rejects(load.call(this, { ...next, signal: controller.signal }), { name: "AbortError" })
        await new Promise<void>(resolve => setImmediate(resolve))
        const prior = await load.call(this, { ...view, snapshotId: first.snapshotId })
        assert.deepEqual(prior.result.rows, first.rows)
        assert.equal(prior.result.loaded, 2)
        const cancel = new AbortController()
        const leaving = load.call(this, { ...next, signal: cancel.signal })
        const remaining = load.call(this, next)
        cancel.abort()
        await assert.rejects(leaving, { name: "AbortError" })
        return remaining
    }, { times: 1 })
    const second = await ok("list")
    assert.deepEqual(second.rows, list.slice(2, 4))
    assert.equal(second.snapshotId, first.snapshotId)
    assert.equal(second.loaded, 4)
    assert.equal(calls.length, 3)
})

test("cursor snapshots follow the chain only as far as needed and keep tokens on the server", async t => {
    const op = operation({ fields, inputs: [{ key: "after", type: "string" }, { key: "size", type: "integer" }],
        page: { kind: "cursor", position: "after", size: "size", next: ["next"] } })
    let cycle = false
    const { ok, read, calls } = await setup(t, op, url => {
        const token = new URL(url, "http://localhost").searchParams.get("after")
        const start = token ? Number(token.slice("private".length)) : 0
        const items = list.slice(start, start + (start === 0 ? 1 : 2))
        const end = start + items.length
        return { items, next: end === list.length ? null : cycle ? "private1" : "private" + end }
    })
    const first = await ok("list")
    assert.deepEqual(first.rows, list.slice(0, 2))
    assert.doesNotMatch(JSON.stringify(first), /private/)
    assert.equal(calls.length, 2)
    assert.deepEqual((await ok("list", { offset: 2 })).rows, list.slice(2, 4))
    assert.deepEqual((await ok("list")).rows, first.rows)
    assert.equal(calls.length, 3)
    assert.deepEqual((await ok("count")).rows, [{ count: list.length }])
    assert.equal(calls.length, 4)
    cycle = true
    assert.ok((await read("list", {}, true)).statusCode >= 400)
    assert.deepEqual((await ok("count")).rows, [{ count: list.length }])
    assert.equal(calls.length, 6)
})

test("a cursor target beyond the maximum reachable row fails before walking the chain", async t => {
    const op = operation({ fields, inputs: [
        { key: "after", type: "string" }, { key: "size", type: "integer", choices: ["2"] },
    ], page: { kind: "cursor", position: "after", size: "size", next: ["next"], total: ["total"] } })
    const { ok, read, calls } = await setup(t, op, url => {
        const offset = Number(new URL(url, "http://localhost").searchParams.get("after"))
        if (offset > 2) return undefined
        return { items: list.slice(offset, offset + 2), next: String(offset + 2), total: 1050 }
    })
    const first = await ok("list")
    assert.equal(first.total, 1050)
    assert.equal((await read("list", { offset: 1048 })).statusCode, 400)
    assert.equal(calls.length, 1)
    const second = await ok("list", { offset: 2 })
    assert.equal(second.snapshotId, first.snapshotId)
    assert.deepEqual(second.rows, list.slice(2, 4))
    assert.equal(calls.length, 2)
})

test("a truncated batch permits paging within its cached rows but not through a sparse gap", async t => {
    const { ok, read, calls } = await setup(t, paged, url => {
        const page = Number(new URL(url, "http://localhost").searchParams.get("page"))
        return { items: page === 1 ? list.slice(0, 3) : list.slice(4, 6), total: list.length }
    })
    const sparse = await ok("list", { offset: 4 })
    const one = { table: { pageSize: 1 } }
    const first = await ok("list", one)
    assert.equal(first.loaded, 4)
    assert.equal(first.continuous, 2)
    assert.equal(first.complete, false)
    assert.equal(first.snapshotId, sparse.snapshotId)
    assert.equal(first.truncated, true)
    assert.equal(first.total, undefined)
    assert.equal(first.more, true)
    const second = await ok("list", { ...one, offset: 1 }, false, {}, first.snapshotId)
    assert.deepEqual(second.rows, list.slice(1, 2))
    assert.equal(second.more, false)
    assert.equal(second.total, undefined)
    assert.ok((await read("list", { ...one, offset: 2 }, false, {}, first.snapshotId)).statusCode >= 400)
    assert.equal(calls.length, 2)
})

test("a manual complete request fills only missing pages and enforces its original snapshot", async t => {
    const { ok, request, calls } = await setup(t, paged, url => {
        const start = (Number(new URL(url, "http://localhost").searchParams.get("page")) - 1) * 2
        return { items: list.slice(start, start + 2), total: list.length }
    })
    const runtime = { offset: 4 }
    const first = await ok("list", runtime)
    assert.equal(first.loaded, 2)
    assert.equal(first.continuous, 0)
    const fill = { componentId: "list", purpose: "complete", snapshotId: first.snapshotId, runtime }
    for (const patch of [{ automatic: true }, { refresh: true }, { componentId: "count", runtime: {} },
        { params: { inputs: { category: "different" } } }, { snapshotId: undefined }, { purpose: "total" }]) {
        assert.equal((await request({ ...fill, ...patch })).statusCode, 400)
    }
    assert.equal(calls.length, 1)
    const response = await request(fill)
    assert.equal(response.statusCode, 200, response.body)
    const filled = response.json()
    assert.deepEqual(filled.rows, first.rows)
    assert.equal(filled.complete, true)
    assert.equal(filled.continuous, list.length)
    assert.equal(filled.snapshotId, first.snapshotId)
    assert.equal((await request(fill)).json().receivedAt, filled.receivedAt)
    assert.deepEqual(calls.map(url => new URL(url, "http://localhost").searchParams.get("page")), ["3", "1", "2", "4"])
    await ok("list", {}, true)
    assert.equal((await request(fill)).json().code, "api_snapshot_expired")
    assert.equal(calls.length, 5)
})

test("total failure preserves the filtered page and a snapshot-only retry runs only count SQL", async t => {
    const create = ApiSnapshots.prototype.create
    const executions: string[][] = []
    let fail = true
    t.mock.method(ApiSnapshots.prototype, "create", function (this: ApiSnapshots, columns: Parameters<typeof create>[0]) {
        const file = create.call(this, columns)
        const execute = file.execute.bind(file)
        t.mock.method(file, "execute", async (...args: Parameters<typeof execute>) => {
            const expected = [...args[2] ?? []]
            executions.push(expected)
            if (fail && expected[0] === "count") throw new ServiceError("unavailable", "统计暂不可用。")
            return execute(...args)
        })
        return file
    })
    const { ok, calls, request } = await setup(t, operation({ fields }), () => ({ items: list }))
    const page = await ok("filtered")
    assert.deepEqual(page.rows, list.slice(2, 3))
    assert.equal(page.totalFailed, true)
    assert.equal(page.total, undefined)
    const retry = { componentId: "filtered", snapshotId: page.snapshotId, purpose: "total" }
    assert.equal((await request(retry)).statusCode, 503)
    fail = false
    const response = await request(retry)
    assert.equal(response.statusCode, 200, response.body)
    assert.deepEqual(response.json().rows, [])
    assert.equal(response.json().total, 5)
    assert.equal(response.json().snapshotId, page.snapshotId)
    assert.deepEqual(executions, [["name", "amount", "paid"], ["count"], ["count"], ["count"]])
    assert.equal(calls.length, 1)
})

test("unpaged totals cannot cause partial aggregates or hide empty and complete results", async t => {
    let total = 300
    const { ok, read } = await setup(t, operation({ fields, page: { kind: "none", total: ["total"] } }),
        () => ({ total, items: list.slice(0, Math.min(total, 2)) }))
    assert.equal((await ok("list")).truncated, true)
    assert.ok((await read("sum")).statusCode >= 400)
    assert.ok((await read("count")).statusCode >= 400)
    total = 2
    assert.deepEqual((await ok("count", {}, true)).rows, [{ count: 2 }])
    total = 0
    assert.deepEqual((await ok("count", {}, true)).rows, [{ count: 0 }])
})

test("a short unknown batch never authorizes another offset or exact count", async t => {
    const { ok, read, calls } = await setup(t, { ...paged, page: { ...paged.page, total: undefined } },
        () => ({ items: list.slice(0, 1) }))
    const first = await ok("list")
    assert.equal(first.truncated, true)
    assert.equal(first.total, undefined)
    assert.equal(first.more, false)
    assert.ok((await read("count")).statusCode >= 400)
    assert.equal(calls.length, 1)
})

test("a direct display spanning a truncated batch can be reauthorized without a new upstream read", async t => {
    const op = { ...paged, page: { ...paged.page, total: undefined } }
    const { ok, read, calls } = await setup(t, op, url => ({
        items: url.includes("page=1") ? list.slice(0, 2) : list.slice(2, 3),
    }))
    const runtime = { table: { pageSize: 3 } }
    const first = await ok("list", runtime)
    assert.equal(first.truncated, true)
    assert.deepEqual(first.rows, list.slice(0, 3))
    const renewed = await ok("list", runtime, false, {}, first.snapshotId)
    assert.deepEqual(renewed.rows, first.rows)
    assert.equal(renewed.truncated, true)
    assert.ok((await read("count", {}, false, {}, first.snapshotId)).statusCode >= 400)
    assert.equal(calls.length, 2)
})

test("a filtered detail stops at the first match and completed numeric sorts reuse SQL and upstream time", async t => {
    const { ok, calls } = await setup(t, {
        ...paged, inputs: [...paged.inputs, { key: "by", type: "string" }, { key: "direction", type: "string" }],
        order: { field: "by", direction: "direction", allowed: ["amount"] },
    }, url => {
        const params = new URL(url, "http://localhost").searchParams
        const start = (Number(params.get("page")) - 1) * 2
        return { items: list.slice(start, start + 2), total: list.length }
    })
    const detail = await ok("details")
    assert.deepEqual(detail.rows, [list[2]])
    assert.equal(detail.total, undefined)
    assert.equal(detail.complete, false)
    assert.equal(calls.length, 2)
    const all = await ok("list", { table: { pageSize: 10 } })
    assert.equal(all.complete, true)
    assert.equal(calls.length, 4)
    const sorted = await ok("list", { orderBy: { field: "amount", direction: "desc" } })
    assert.deepEqual(sorted.rows, list.slice(-2).reverse())
    assert.equal(sorted.snapshotId, all.snapshotId)
    assert.ok(all.receivedAt)
    assert.equal(sorted.receivedAt, all.receivedAt)
    assert.equal(sorted.evaluatedDay, all.evaluatedDay)
    assert.equal(calls.length, 4)
})

test("upstream collation is retained across overlapping display windows and failed refreshes", async t => {
    const names = ["a", "b", "C", "D"]
    let broken = false
    const { ok, read, calls } = await setup(t, {
        ...paged, inputs: [...paged.inputs, { key: "by", type: "string" }, { key: "direction", type: "string" }],
        order: { field: "by", direction: "direction", allowed: ["name"] },
    }, url => {
        const params = new URL(url, "http://localhost").searchParams
        const start = (Number(params.get("page")) - 1) * 2
        const items = names.slice(start, start + (broken ? 3 : 2)).map(name => ({ name, amount: 1, paid: true }))
        return { items, total: names.length }
    })
    const runtime = { table: { pageSize: 3 }, orderBy: { field: "name", direction: "asc" as const } }
    const first = await ok("list", runtime)
    const next = await ok("list", { ...runtime, offset: 3 })
    assert.deepEqual([...first.rows, ...next.rows].map(row => row.name), names)
    assert.equal(calls.length, 2)
    assert.ok(calls.every(url => url.includes("by=name")))
    broken = true
    assert.ok((await read("list", runtime, true)).statusCode >= 400)
    assert.deepEqual((await ok("list", runtime)).rows, first.rows)
    assert.equal(calls.length, 3)
})

test("a reported end cannot hide later nonempty pages or infer a count from a sparse gap", async t => {
    const op = { ...paged, page: { ...paged.page, total: undefined, more: ["more"] } }
    const { ok, read } = await setup(t, op, url => {
        const page = Number(new URL(url, "http://localhost").searchParams.get("page"))
        return { items: page > 3 ? [] : list.slice(0, 2), more: page === 1 }
    })
    assert.equal((await ok("list", { offset: 4 })).total, undefined)
    assert.ok((await read("count")).statusCode >= 400)
    await ok("list", { offset: 8 })
    assert.deepEqual((await ok("count")).rows, [{ count: 4 }])
    assert.ok((await read("list", { offset: 4 })).statusCode >= 400)
})

test("one-row aggregates request independent batches and reject known impossible scans early", async t => {
    const items = Array.from({ length: 513 }, (_, i) => list[i % list.length]!)
    const op = { ...paged, inputs: paged.inputs.map(input => ({ ...input, choices: undefined })) }
    let total = items.length
    const { ok, read, calls } = await setup(t, op, url => {
        const params = new URL(url, "http://localhost").searchParams
        const size = Number(params.get("size"))
        const start = (Number(params.get("page")) - 1) * size
        return { items: items.slice(start, start + size), total }
    })
    const expected = items.reduce((sum, item) => sum + item.amount, 0)
    assert.deepEqual((await ok("having")).rows, [{ c0: expected }])
    assert.equal(calls.length, 11)
    assert.ok(calls.every(url => url.includes("size=50")))
    total = 1_000_000
    assert.ok((await read("having", {}, true)).statusCode >= 400)
    assert.equal(calls.length, 12)
    assert.deepEqual((await ok("having")).rows, [{ c0: expected }])
    assert.equal(calls.length, 12)
})

test("concurrent sparse jumps reserve the last batch only once and a failed fetch releases its slot", async t => {
    // Exercise the loader's accounting without launching 512 SQLite workers or HTTP requests.
    const create = ApiSnapshots.prototype.create
    t.mock.method(ApiSnapshots.prototype, "create", function (this: ApiSnapshots, columns: Parameters<typeof create>[0]) {
        const file = create.call(this, columns)
        t.mock.method(file, "append", async () => {})
        t.mock.method(file, "execute", async () => list.slice(0, 2))
        return file
    })
    let calls = 0
    t.mock.method(ApiTransport.prototype, "request", async () => {
        if (++calls === 512) return { status: 503, body: {} }
        if (calls > 512) await new Promise(resolve => setTimeout(resolve, 100))
        return { status: 200, body: { items: list.slice(0, 2), more: true } }
    })
    const op = { ...paged, page: { ...paged.page, total: undefined, more: ["more"] } }
    const { ok, read } = await setup(t, op, () => undefined)
    await ok("list")
    assert.ok((await read("count")).statusCode >= 400)
    assert.equal(calls, 512)
    const results = await Promise.all([read("list", { offset: 1022 }), read("list", { offset: 1024 })])
    assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 400])
    assert.equal(calls, 513)
})

test("unpaged responses retain all projected rows within budget for SQL paging, search and count", async t => {
    const items = Array.from({ length: 305 }, (_, i) => ({ name: String(i), amount: i, paid: false }))
    const { ok, read, calls } = await setup(t, operation({ fields }), () => ({ items }))
    const first = await ok("list")
    assert.equal(first.total, items.length)
    assert.equal(first.truncated, false)
    assert.deepEqual((await ok("list", { offset: 300 })).rows, items.slice(300, 302))
    assert.deepEqual((await ok("list", { table: { search: { fields: ["name"], value: "303" } } })).rows, [items[303]])
    assert.deepEqual((await ok("filtered", { offset: 300 })).rows, [items[303]])
    assert.deepEqual((await ok("count")).rows, [{ count: items.length }])
    assert.equal(calls.length, 1)
    items[0]!.name = "x".repeat(65537)
    assert.ok((await read("list", {}, true)).statusCode >= 400)
    assert.deepEqual((await ok("list")).rows, first.rows)
    assert.equal(calls.length, 2)
})
