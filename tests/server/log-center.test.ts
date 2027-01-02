import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import Database from "better-sqlite3"
import test from "node:test"
import Fastify from "fastify"
import { SessionService } from "../../server/auth/session.js"
import { TurnTrace } from "../../server/ai/turn-trace.js"
import { ServiceError } from "../../server/errors.js"
import { registerErrorHandler } from "../../server/http/error-handler.js"
import { actionProgress, logRequests } from "../../server/http/workspace-log.js"
import { LogCenter } from "../../server/operations/log-center.js"
import { logPageSchema, type LogEvent } from "../../shared/schemas/log-center.js"
import { assistantInput } from "../fixtures/assistant-input.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

test("workspace logs enforce scope, revision, runtime event shape and no-store without recording data", async t => {
    const { app, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const source = await createSource(cookie, "private-source", createSqliteFile("private-status", ["private-row"]))
    const post = (url: string, payload: object, extra = {}) =>
        app.inject({ method: "POST", url, headers: { ...headers, ...extra }, payload })
    const create = async () => {
        const response = await post("/api/workspaces", { ...documentFor(source), title: "private-title" })
        assert.equal(response.statusCode, 201, response.body)
        return response.json<{ id: string; revision: number }>()
    }
    const { id, revision } = await create()
    const other = await create()
    const path = "/api/workspaces/" + id
    const logs = path + "/logs"
    const runtime = logs + "/runtime"
    const info = { revision, code: "render_failure" }
    const get = (url: string) => app.inject({ method: "GET", url, headers })
    assert.equal((await app.inject({ method: "GET", url: logs })).statusCode, 401)
    assert.equal((await app.inject({ method: "POST", url: runtime, headers: WRITE_HEADERS, payload: info })).statusCode, 401)
    assert.equal((await get(logs + "?workspaceId=" + other.id)).statusCode, 400)
    for (const extra of [{ code: "other" }, { message: "private-error" }, { workspaceId: other.id }, { sql: "private-query" }]) {
        assert.equal((await post(runtime, { ...info, ...extra })).statusCode, 400)
    }
    assert.equal((await post(runtime, { ...info, revision: revision + 1 })).statusCode, 409)
    assert.equal((await post(runtime, info)).statusCode, 200)
    const payload = { revision, componentId: "table" }
    assert.equal((await post(path + "/query", payload)).statusCode, 200)
    assert.equal((await post(path + "/query", payload, { "x-shuriva-page-info": "total" })).statusCode, 200)
    const failed = await post(path + "/query", { ...payload, revision: revision + 1 })
    assert.equal(failed.statusCode, 409)
    const response = await get(logs)
    assert.equal(response.headers["cache-control"], "no-store")
    const { items } = logPageSchema.parse(response.json())
    assert.ok(items.every(item => item.workspaceId === id))
    assert.deepEqual(items.map(item => item.kind === "ai" ? "" : item.code).sort(), ["create", "render_failure", "rows", "rows", "total"])
    assert.equal(items.find(item => item.kind === "query" && item.outcome === "failed")?.kind, "query")
    const runtimeOnly = await get(logs + "?kind=runtime")
    assert.equal(runtimeOnly.json().items.length, 1)
    const global = await get("/api/logs")
    assert.equal(global.statusCode, 404)
    assert.doesNotMatch(JSON.stringify(items), /private-|credential|cookie|records|sql/i)
    assert.ok(!response.body.includes(source))
    const foreign = (await get("/api/workspaces/" + other.id + "/logs")).json().items[0]
    assert.equal((await get(logs + "?id=" + foreign.requestId)).json().items.length, 0)
    assert.equal((await get(logs + "?before=" + foreign.requestId)).json().items.length, 0)
    const read = items.find(item => item.kind === "query" && item.code === "rows" && item.outcome === "succeeded")
    assert.ok(read?.kind === "query" && read.componentRef)
    assert.equal(read.rowCount, 1)
    assert.equal(response.json().components[read.componentRef], "Records")
    const parentRequestId = failed.headers["x-shuriva-log-request"]
    assert.ok(typeof parentRequestId === "string")
    const failure = { revision, code: "auto_refresh_failure", componentId: "table", parentRequestId }
    assert.equal((await post(runtime, failure)).statusCode, 200)
    assert.equal((await post(runtime, failure)).statusCode, 200)
    assert.equal((await get(logs + "?id=" + parentRequestId)).json().items.length, 2, "Duplicate reports share a single runtime event")
    assert.equal((await post(runtime, { ...failure, componentId: "private-invalid" })).statusCode, 200)
    const second = "/api/workspaces/" + other.id + "/logs"
    assert.equal((await post(second + "/runtime", failure)).statusCode, 200)
    assert.deepEqual((await get(second + "?id=" + parentRequestId)).json().items, [])
    const linked = logPageSchema.parse((await get(logs + "?id=" + parentRequestId)).json())
    assert.deepEqual(linked.items.map(row => row.kind), ["runtime", "query"])
    assert.ok(linked.items.every(item => item.kind !== "ai" && item.componentRef === read.componentRef))
    assert.doesNotMatch((await get(logs)).body, /private-|parentRequestId.*private-error/)
})

test("a copy starts its own log while recycling and restoring preserve the original history", async t => {
    const { app, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const source = await createSource(cookie, "local", createSqliteFile("active", ["one"]))
    const base = "/api/workspaces"
    const post = async (path: string, payload: object) => {
        const response = await app.inject({ method: "POST", url: base + path, headers, payload })
        assert.ok(response.statusCode < 300, response.body)
        return response
    }
    const history = async (id: string) => {
        const response = await app.inject({ method: "GET", url: base + "/" + id + "/logs", headers })
        const page = logPageSchema.parse(response.json())
        assert.ok(page.items.every(item => item.workspaceId === id))
        return page
    }
    const { id } = (await post("", documentFor(source))).json<{ id: string }>()
    const query = await post("/" + id + "/query", { componentId: "table", revision: 1 })
    const request = query.headers["x-shuriva-log-request"]
    assert.ok(request)
    const copy = (await post("/" + id + "/duplicate", { revision: 1, title: "副本" })).json<{ id: string }>()
    const manage = "/" + id + "/manage"
    await post(manage, { action: "trash", revision: 1, organizationRevision: 0 })
    const recycled = await history(id)
    assert.ok(recycled.items.some(item => item.requestId === request))
    assert.deepEqual(recycled.components, {})
    await post(manage, { action: "restore", revision: 2, organizationRevision: 1 })
    const restored = await history(id)
    assert.ok(restored.items.some(item => item.requestId === request))
    assert.deepEqual(Object.values(restored.components), ["Records"])
    const duplicate = await history(copy.id)
    assert.deepEqual(duplicate.items.map(item => item.kind === "operation" && item.code), ["duplicate"])
})

test("revocation during request intake prevents a runtime report from being recorded", async t => {
    const { app, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const source = await createSource(cookie, "local", createSqliteFile("active", ["one"]))
    const result = await app.inject({ method: "POST", url: "/api/workspaces", headers, payload: documentFor(source) })
    const url = "/api/workspaces/" + result.json().id + "/logs"
    const check = SessionService.prototype.isAuthenticated
    const revoke = t.mock.method(SessionService.prototype, "isAuthenticated", function (this: SessionService, token?: string) {
        const allowed = check.call(this, token)
        if (allowed) this.logout(token)
        return allowed
    })
    const posted = await app.inject({ method: "POST", url: url + "/runtime", headers, payload: { revision: 1, code: "render_failure" } })
    assert.equal(posted.statusCode, 401)
    revoke.mock.restore()
    const logs = await app.inject({ method: "GET", url: url + "?kind=runtime", headers: { cookie: await login() } })
    assert.deepEqual(logPageSchema.parse(logs.json()).items, [])
})

test("mixed logs page across identical timestamps, restrict models, reject extra data and age out", async t => {
    let history: LogCenter
    t.after(() => history?.close())
    const { directory } = await createFixture(t)
    let now = Date.now()
    history = new LogCenter(directory, () => now)
    const workspaceId = randomUUID()
    const other = randomUUID()
    const input = assistantInput({ datasourceIds: [randomUUID()], instruction: "private-request" })
    const base = { workspaceId, startedAt: now, elapsedMs: 1, outcome: "succeeded" as const }
    for (let i = 0; i < 14; i++) {
        new TurnTrace(input, randomUUID()).finish(report => history.save({ ...report, workspaceId, startedAt: now }), "answer")
        history.record({ ...base, requestId: randomUUID(), kind: "query", code: "rows" })
        history.record({ ...base, requestId: randomUUID(), kind: "operation", code: "save" })
        history.runtime(workspaceId, "auto_refresh_failure")
    }
    history.runtime(other, "script_failure")
    assert.deepEqual(history.list(other, {}).models, [])
    const ids = new Set<string>()
    let before: string | undefined
    for (const size of [25, 25, 6]) {
        const page = history.list(workspaceId, { before })
        assert.equal(page.items.length, size)
        assert.equal(page.models.length, 1)
        for (const item of page.items) {
            assert.equal(item.workspaceId, workspaceId)
            ids.add(item.kind === "ai" ? item.traceId : item.requestId)
        }
        before = page.next ?? undefined
    }
    assert.equal(before, undefined)
    assert.equal(ids.size, 56)
    const unsafe = { ...base, requestId: randomUUID(), kind: "operation", code: "save", message: "private-message" } as const
    history.record(unsafe)
    assert.equal(history.list(workspaceId, {}).writeFailed, true)
    assert.equal(history.list(other, {}).writeFailed, false)
    assert.equal(history.list(workspaceId, { id: unsafe.requestId }).items.length, 0)
    history.runtime(workspaceId, "script_trial_failure")
    assert.equal(history.list(workspaceId, {}).writeFailed, false)
    now += 14 * 86_400_000
    assert.deepEqual(history.list(workspaceId, {}).items, [])
})

test("a busy workspace retains more than 5000 recent events through their full retention period", async t => {
    let history: LogCenter
    t.after(() => history?.close())
    const { directory } = await createFixture(t)
    let now = Date.now()
    history = new LogCenter(directory, () => now)
    const workspaceId = randomUUID()
    const id = randomUUID()
    history.record({ workspaceId, requestId: id, kind: "query", code: "rows", outcome: "succeeded", startedAt: now, elapsedMs: 1 })
    const db = new Database(join(directory, "assistant-traces.sqlite"))
    try {
        const insert = db.prepare(`INSERT INTO log_events (id, workspace, started, kind, outcome, report)
            SELECT @next, workspace, started, kind, outcome, json_set(report, '$.requestId', @next) FROM log_events WHERE id = @id`)
        db.transaction(() => {
            for (let i = 0; i < 5000; i++) insert.run({ id, next: randomUUID() })
        })()
        history.runtime(workspaceId, "render_failure")
        assert.equal(history.list(workspaceId, { id }).items[0]?.requestId, id)
        now += 14 * 86_400_000
        history.start()
        assert.deepEqual(db.prepare("SELECT count(*) AS n FROM log_events").get(), { n: 0 })
    } finally {
        db.close()
    }
})

test("a denied receipt after dispatch cannot report a definitive failure or leak the error", async t => {
    const app = Fastify()
    t.after(() => app.close())
    registerErrorHandler(app)
    const records: LogEvent[] = []
    const log = logRequests({ record: value => records.push(value) })
    const id = randomUUID()
    for (const stage of ["before", "after"]) {
        app.post("/" + stage + "/:id", log("api_confirm", request => {
            if (stage === "after") actionProgress(request).dispatched = true
            throw new ServiceError("unauthorized", "private-message")
        }))
    }
    for (const stage of ["before", "after"]) {
        const response = await app.inject({ method: "POST", url: "/" + stage + "/" + id })
        assert.equal(response.statusCode, 401)
    }
    assert.deepEqual(records.map(item => item.outcome), ["failed", "unknown"])
    assert.ok(records.every(item => item.workspaceId === id && item.reason === "unauthorized"))
    assert.doesNotMatch(JSON.stringify(records), /private-message/)
})
