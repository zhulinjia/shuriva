import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { join } from "node:path"
import Database from "better-sqlite3"
import { LogCenter } from "../../server/operations/log-center.js"
import { DRAFT_LOG_HEADER } from "../../shared/log-headers.js"
import { agentLogDetailSchema, agentLogPageSchema } from "../../shared/schemas/agent-log.js"
import { logPageSchema } from "../../shared/schemas/log-center.js"
import { assistantInput } from "../fixtures/assistant-input.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

test("only a fresh workspace creation can claim its session's earlier turns and previews", async t => {
    const { app, login, createSource, createSqliteFile } = await createFixture(t)
    const first = await login()
    const second = await login()
    const datasourceId = await createSource(first, "private-source", createSqliteFile("private-status", ["private-row"]))
    const document = documentFor(datasourceId)
    const thread = randomUUID()
    const draft = randomUUID()
    const alternate = randomUUID()
    const post = (url: string, cookie: string, key: string, payload: object, headers = {}) =>
        app.inject({ method: "POST", url, headers: { ...WRITE_HEADERS, cookie, [DRAFT_LOG_HEADER]: key, ...headers }, payload })
    async function turn(cookie: string, key: string) {
        const input = assistantInput({ datasourceIds: [datasourceId], instruction: "private-question" })
        const response = await post("/api/assistant/turns", cookie, key, { ...input, conversationId: thread })
        assert.ok(response.json().traceId)
        return input.requestId
    }
    const included = [await turn(first, draft), await turn(first, draft)]
    const otherTab = await turn(first, alternate)
    const otherSession = await turn(second, draft)
    const base = "/api/assistant/executions"
    const get = (query = "") => app.inject({ method: "GET", url: base + query, headers: { cookie: first } })
    const pending = agentLogPageSchema.parse((await get("?scope=unassigned&conversationId=" + thread)).json())
    assert.equal(pending.items.length, 4)
    assert.ok(pending.items.every(row => !row.workspaceId && row.outcome === "failed" && row.state === "finished" && row.detailed))
    const before = pending.items.find(row => row.requestId === included[0])!
    const detail = await get("/" + before.traceId)
    assert.equal(detail.headers["cache-control"], "no-store")
    const original = agentLogDetailSchema.parse(detail.json())
    assert.deepEqual(original.summary, before)
    assert.ok(original.entries.length)
    const remaining = agentLogDetailSchema.parse((await get("/" + before.traceId + "?after=1")).json())
    assert.ok(remaining.entries.every(entry => entry.seq > 1))
    for (const invalid of ["?from=5&until=5", "?scope=other", "?workspaceId=" + randomUUID() + "&scope=unassigned",
        "?unknown=1", "/bad", "/" + before.traceId + "?after=-1", "/" + before.traceId + "?id=1"]) {
        assert.equal((await get(invalid)).statusCode, 400)
    }
    assert.equal((await get("/" + randomUUID())).statusCode, 404)
    const preview = await post("/api/workspaces/preview", first, draft, { document, componentId: "table" })
    assert.equal(preview.statusCode, 200, preview.body)
    async function create(cookie: string, key: string, operation = randomUUID()) {
        const result = await post("/api/workspaces", cookie, key, document, { "Idempotency-Key": operation })
        assert.equal(result.statusCode, 201, result.body)
        return result.json<{ id: string }>().id
    }
    const receipt = randomUUID()
    const a = await create(first, draft, receipt)
    assert.equal(await create(first, alternate, receipt), a)
    const b = await create(first, alternate)
    const c = await create(second, draft)
    const repeated = await create(first, draft)
    assert.deepEqual((await get("?scope=unassigned")).json().items, [])
    const all = await get("?scope=all")
    assert.equal(all.headers["cache-control"], "no-store")
    assert.equal(agentLogPageSchema.parse(all.json()).items.length, 4)
    assert.doesNotMatch(all.body, /private-|draft_entries|draft_claims|encrypted_payload/)
    for (const id of [before.traceId, before.requestId]) {
        const found = agentLogPageSchema.parse((await get("?id=" + id + "&workspaceId=" + a)).json())
        assert.deepEqual(found.items, [{ ...before, workspaceId: a }])
        assert.deepEqual((await get("?id=" + id + "&workspaceId=" + b)).json().items, [])
    }
    const claimed = agentLogDetailSchema.parse((await get("/" + before.traceId)).json())
    assert.equal(claimed.summary.workspaceId, a)
    assert.deepEqual(claimed.entries, original.entries)
    for (const [id, ids] of [[a, included], [b, [otherTab]], [c, [otherSession]], [repeated, []]] as const) {
        const response = await app.inject({ method: "GET", url: "/api/workspaces/" + id + "/logs", headers: { cookie: first } })
        const { items } = logPageSchema.parse(response.json())
        assert.ok(items.every(row => row.workspaceId === id))
        assert.deepEqual(items.filter(row => row.kind === "ai").map(row => row.requestId).sort(), [...ids].sort())
        assert.equal(items.filter(row => row.kind === "query").length, id === a ? 1 : 0)
        assert.doesNotMatch(response.body, /private-|draft_entries|draft_claims/)
        assert.ok(!response.body.includes(draft))
    }
})

test("pending previews survive restart, late completions attach once and unrelated drafts stay out", async t => {
    let history: LogCenter
    t.after(() => history?.close())
    const { directory } = await createFixture(t)
    let now = Date.now()
    history = new LogCenter(directory, () => now)
    const key = randomUUID()
    const workspaceId = randomUUID()
    const preview = (startedAt: number, draft = key) => history.record({ requestId: randomUUID(), kind: "query",
        code: "preview", startedAt, elapsedMs: 2, outcome: "succeeded" }, draft)
    preview(now)
    preview(now, randomUUID())
    history.close()
    const db = new Database(join(directory, "assistant-traces.sqlite"))
    try {
        const remove = db.prepare("DELETE FROM log_events WHERE id IN (SELECT entry FROM draft_entries WHERE draft <> ?)")
        assert.equal(remove.run(key).changes, 1)
        assert.deepEqual(db.prepare("SELECT count(*) AS n FROM draft_entries").get(), { n: 1 })
    } finally { db.close() }
    history = new LogCenter(directory, () => now)
    now += 10
    history.record({ kind: "operation", code: "create", requestId: randomUUID(), workspaceId,
        startedAt: now, elapsedMs: 1, outcome: "succeeded" }, key)
    const late = { requestId: randomUUID(), kind: "query", code: "preview",
        startedAt: now - 2, elapsedMs: 3, outcome: "succeeded" } as const
    history.record(late, key)
    history.record(late, key) // Force a duplicate-key write failure after resolving the actual owner.
    assert.equal(history.list(workspaceId, {}).writeFailed, true)
    assert.equal(history.list(null, {}).writeFailed, false)
    preview(now + 1)
    assert.equal(history.list(workspaceId, {}).writeFailed, true)
    preview(now - 1)
    assert.equal(history.list(workspaceId, {}).writeFailed, false)
    assert.equal(history.list(workspaceId, { kind: "query" }).items.length, 3)
    assert.equal(history.list(null, {}).items.length, 1)
    now += 15 * 86_400_000
    history.start()
    assert.equal(history.list(null, {}).items.length, 0)
})
