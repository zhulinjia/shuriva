import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import Database from "better-sqlite3"
import { LogCenter } from "../../server/operations/log-center.js"
import { TurnTrace } from "../../server/ai/turn-trace.js"
import { type AssistantTrace } from "../../shared/schemas/assistant-trace.js"
import { logPageSchema } from "../../shared/schemas/log-center.js"
import { assistantInput } from "../fixtures/assistant-input.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

test("administrator history survives restart and paginates without evicting active traces or model names", async t => {
    const close: (() => void)[] = []
    t.after(() => { for (const release of close) release() })
    const { directory } = await createFixture(t)
    let now = Date.now()
    const history = new LogCenter(directory, () => now)
    close.push(() => history.close())
    assert.equal(existsSync(join(directory, "assistant-traces.sqlite")), false)
    history.start()
    history.start()
    const input = assistantInput({ datasourceIds: [randomUUID()], instruction: "private-request" })
    const first = randomUUID()
    const thread = randomUUID()
    let sample: AssistantTrace | undefined
    new TurnTrace(input, first, thread).finish(value => { sample = value; history.save(value) }, "answer")
    assert.ok(sample)
    for (let i = 0; i < 25; i++) history.save({ ...sample, traceId: randomUUID(), outcome: "draft" })
    const page = history.list(null, { conversationId: thread, provider: sample.provider, model: sample.model })
    assert.equal(page.items.length, 25)
    assert.ok(page.next)
    const oldest = history.list(null, { before: page.next }).items[0]
    assert.equal(oldest?.kind === "ai" && oldest.traceId, first)
    assert.equal(history.list(null, { outcome: "answer", id: input.requestId }).items.length, 1)
    assert.equal(history.list(null, { from: now + 86_400_000 }).items.length, 0)
    assert.equal(history.list(null, { until: sample.startedAt }).items.length, 0)
    assert.equal(history.list(null, { conversationId: randomUUID() }).items.length, 0)
    history.close()
    const reopened = new LogCenter(directory, () => now)
    close.push(() => reopened.close())
    reopened.start()
    assert.equal(reopened.read(first, null).traceId, first)
    const db = new Database(join(directory, "assistant-traces.sqlite"))
    close.push(() => db.close())
    db.transaction(() => {
        const insert = db.prepare(`INSERT INTO traces (trace, request, conversation, started, provider, model, outcome, summary, report)
            SELECT @id, request, conversation, started, provider, @model, outcome,
                json_set(summary, '$.traceId', @id, '$.model', @model),
                json_set(report, '$.traceId', @id, '$.model', @model) FROM traces WHERE trace = @first`)
        for (let i = 0; i < 2001; i++) insert.run({ id: randomUUID(), model: i.toString(16).padStart(16, "0"), first })
    })()
    const workspaceId = randomUUID()
    const protectedTrace = randomUUID()
    reopened.save({ ...sample, traceId: protectedTrace, workspaceId })
    const latest = randomUUID()
    reopened.save({ ...sample, traceId: latest })
    assert.deepEqual(db.prepare("SELECT COUNT(*) AS n FROM traces").get(), { n: 2029 })
    assert.equal(reopened.read(first, null).traceId, first)
    assert.ok(logPageSchema.parse(reopened.list(null, {})).models.length > 2000)
    assert.equal(reopened.read(protectedTrace, workspaceId).workspaceId, workspaceId)
    assert.throws(() => reopened.read(protectedTrace, null), { code: "not_found" })
    now += 15 * 86_400_000
    assert.equal(reopened.list(null, {}).items.length, 0)
    assert.throws(() => reopened.read(latest, null), { code: "not_found" })
    reopened.save({ ...sample, startedAt: now, traceId: randomUUID() })
    assert.deepEqual(db.prepare("SELECT COUNT(*) AS n FROM traces WHERE json_extract(summary, '$.workspaceId') IS NULL").get(), { n: 1 })
    assert.equal(reopened.list(workspaceId, {}).items.length, 0)
    const unsafe = { ...sample, prompt: "private" }
    reopened.save(unsafe)
    assert.ok(reopened.list(null, {}).writeFailed)
    assert.equal(reopened.list(null, {}).items.length, 1)
})

test("console pages include events and preserve timestamp order when turns finish out of order", async t => {
    let history: LogCenter
    t.after(() => history?.close())
    const { directory } = await createFixture(t)
    history = new LogCenter(directory)
    const base = Date.now() - 10000
    const expected: string[] = []
    const input = assistantInput({ datasourceIds: [randomUUID()], instruction: "never-log-this" })
    // A newer request finishes first. More than one page starts in the same millisecond.
    for (const offset of [2, ...Array<number>(26).fill(1), 0]) {
        const id = randomUUID()
        const trace = new TurnTrace(input, id)
        trace.record({ kind: "stage", stage: "sources" })
        trace.finish(report => history.save({ ...report, startedAt: base + offset }), "answer")
        if (offset === 1) expected.splice(1, 0, id)
        else expected.push(id)
    }
    const first = history.list(null, {})
    assert.ok(first.next)
    const last = history.list(null, { before: first.next })
    assert.equal(last.next, null)
    const items = [...first.items, ...last.items]
    assert.deepEqual(items.map(item => item.kind === "ai" && item.traceId), expected)
    assert.ok(items.every(item => item.kind === "ai" && item.events[0]?.event.kind === "stage"))
    assert.doesNotMatch(JSON.stringify(items), /never-log-this/)
    assert.equal(history.list(null, { before: randomUUID() }).items.length, 0)
})

test("workspace filtering isolates saved edits across pages without persisting their titles or documents", async t => {
    const { app, login } = await createFixture(t)
    const cookie = await login()
    const datasourceId = randomUUID()
    const conversationId = randomUUID()
    const target = randomUUID()
    const other = randomUUID()
    const input = assistantInput({ datasourceIds: [datasourceId], instruction: "private-instruction" })
    const document = { ...documentFor(datasourceId), title: "private-title" }
    async function send(workspaceId?: string) {
        const editor = workspaceId ? { kind: "saved", workspaceId, revision: 1 } : { kind: "newDraft" }
        const payload = { ...input, conversationId, requestId: randomUUID(), surface: "edit", editor: { ...editor, localRevision: 0, document } }
        const response = await app.inject({ method: "POST", url: "/api/assistant/turns", headers: { ...WRITE_HEADERS, cookie }, payload })
        assert.ok(response.json().traceId)
    }
    await send(target)
    await send(other)
    await send()
    for (let i = 0; i < 25; i++) await send(target)
    const url = (id: string) => "/api/workspaces/" + id + "/logs"
    const get = (id: string, params = "") => app.inject({ method: "GET", url: url(id) + params, headers: { cookie } })
    assert.equal((await app.inject({ method: "GET", url: url(target) })).statusCode, 401)
    assert.equal((await get("invalid")).statusCode, 400)
    const page = logPageSchema.parse((await get(target, "?conversationId=" + conversationId)).json())
    assert.ok(page.next)
    assert.equal(page.items.length, 25)
    assert.ok(page.items.every(item => item.workspaceId === target))
    const last = logPageSchema.parse((await get(target, "?before=" + page.next)).json())
    assert.deepEqual(last.items.map(item => item.workspaceId), [target])
    assert.equal(last.next, null)
    assert.equal((await get(other)).json().items.length, 1)
    assert.equal((await get(randomUUID())).json().items.length, 0)
    const log = await get(other, "?before=" + page.next)
    assert.deepEqual(logPageSchema.parse(log.json()).items, [])
    const trace = page.items[0]
    assert.ok(trace?.kind === "ai")
    assert.equal((await app.inject({ method: "GET", url: "/api/assistant/traces/" + trace.traceId, headers: { cookie } })).statusCode, 404)
    assert.doesNotMatch(log.body, /private-|records|document|instruction/i)
    assert.ok(!log.body.includes(datasourceId))
})

test("the internal trace database cannot be connected as a business datasource", async t => {
    const { app, login, storage } = await createFixture(t)
    const cookie = await login()
    const blocked = await app.inject({
        method: "POST", url: "/api/datasources", headers: { ...WRITE_HEADERS, cookie },
        payload: { name: "internal", engine: "sqlite", config: { path: join(storage.dataDir, "assistant-traces.sqlite") } },
    })
    assert.equal(blocked.statusCode, 400)
    assert.doesNotMatch(blocked.body, /assistant-traces\.sqlite/)
})

test("failed assistant turns are retrievable by trace and request, with admin access only", async t => {
    const { app, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const source = await createSource(cookie, "private-name", createSqliteFile("private", ["private-value"]))
    const created = await app.inject({ method: "POST", url: "/api/workspaces", headers: { cookie, ...WRITE_HEADERS }, payload: documentFor(source) })
    assert.equal(created.statusCode, 201)
    const { id: workspaceId, document } = created.json()
    const payload = { ...assistantInput({ datasourceIds: [source], instruction: "private-instruction" }), surface: "edit",
        editor: { kind: "saved", workspaceId, revision: 1, localRevision: 0, document } }
    const failed = await app.inject({ method: "POST", url: "/api/assistant/turns", headers: { cookie, ...WRITE_HEADERS }, payload })
    assert.ok(failed.statusCode >= 400)
    const { traceId } = failed.json()
    const get = (path: string, owner?: string) => app.inject({ method: "GET", url: (path.startsWith("/") ? "/api/assistant/traces" : "/api/workspaces/" + workspaceId + "/logs") + path,
        headers: owner ? { cookie: owner } : {} })
    assert.equal((await get("")).statusCode, 401)
    assert.equal((await get("/" + traceId)).statusCode, 401)
    assert.equal((await get("?unknown=name", cookie)).statusCode, 400)
    assert.equal((await get("?from=2&until=1", cookie)).statusCode, 400)
    assert.equal((await get("/" + randomUUID(), cookie)).statusCode, 404)
    for (const id of [payload.requestId, traceId]) {
        const response = await get("?id=" + id + "&outcome=failed", cookie)
        assert.equal(response.headers["cache-control"], "no-store")
        const report = logPageSchema.parse(response.json()).items[0]
        assert.ok(report?.kind === "ai")
        assert.equal(report.traceId, traceId)
        assert.ok(report.events.length > 0)
        assert.doesNotMatch(response.body, /private-|instruction|apiKey|session|cookie/)
    }
    const detail = await get("/" + traceId, cookie)
    assert.equal(detail.statusCode, 404)
    assert.doesNotMatch(detail.body, /private-|instruction|apiKey|session|cookie/)
})
