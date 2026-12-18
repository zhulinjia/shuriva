import assert from "node:assert/strict"
import { createServer, type ServerResponse } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { buildSchema, graphqlSync } from "graphql"
import { ApiActions } from "../../server/actions/api-actions.js"
import { importGraphql } from "../../server/datasources/api/graphql.js"
import { createDatasourceModule } from "../../server/datasources/module.js"
import { createStorage } from "../../server/storage.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import type { ApiSource } from "../../shared/schemas/api-source.js"
import type { ApiPrepare } from "../../shared/schemas/api-action.js"
import { operation } from "../fixtures/api-origin.js"

const session = "private-session"
const current = () => {}
const success = (response: ServerResponse) => response.end(JSON.stringify({ ok: true, extra: "private-reply" }))
const inputs = { text: "private-input" }

async function setup(t: TestContext, answer: (response: ServerResponse, body: string) => void = success) {
    const calls: { key?: string | string[]; body: string }[] = []
    const http = createServer(async (req, res) => {
        let body = ""
        for await (const chunk of req) body += chunk
        calls.push({ key: req.headers["idempotency-key"], body })
        answer(res, body)
    })
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve))
    const address = http.address()
    if (!address || typeof address === "string") throw Error("no port")
    const endpoint = "http://127.0.0.1:" + address.port
    const old = process.env.SHURIVA_API_ALLOWED_ORIGINS
    process.env.SHURIVA_API_ALLOWED_ORIGINS = endpoint
    const dir = mkdtempSync(join(tmpdir(), "shuriva-dispatch-"))
    const cleanup: (() => Promise<void>)[] = []
    t.after(async () => {
        if (old === undefined) delete process.env.SHURIVA_API_ALLOWED_ORIGINS
        else process.env.SHURIVA_API_ALLOWED_ORIGINS = old
        http.closeAllConnections()
        http.close()
        for (const close of cleanup) await close()
        rmSync(dir, { recursive: true, force: true })
    })
    function connect() {
        const storage = createStorage(dir)
        const store = new WorkspaceStore(storage)
        const { sources, apiWriter } = createDatasourceModule(storage, store)
        const api = sources.api
        const actions = new ApiActions(storage, apiWriter, store.requireWorkspace.bind(store))
        actions.recover()
        cleanup.push(async () => {
            if (!storage.db.open) return
            await sources.close()
            storage.close()
        })
        function bind(source: ApiSource, operationId = "submit") {
            const { id } = api.save({ source, revision: 0 })
            const revision = api.settings(id).revisions[operationId]!
            const create = (actionId: string): ApiPrepare => {
                const doc = workspaceDocumentSchema.parse({ version: 2, title: "操作", queries: [], components: [],
                    apiActions: [{ id: actionId, operationId, revision, datasourceId: id }] })
                const w = store.create(doc)
                return { workspaceId: w.id, revision: w.revision, actionId, inputs }
            }
            return { id, request: create("send"), other: create("second") }
        }
        return { storage, api, actions, store, bind, sources }
    }
    const op = operation({ id: "submit", kind: "write", method: "POST", path: "/submit", name: "提交",
        constants: { method: "private-fixed" }, fields: [], success: { path: ["ok"], equals: true },
        inputs: [{ key: "method", type: "string" }, { key: "text", type: "string", required: true }] })
    const source: ApiSource = { engine: "rest", endpoint, name: "测试", auth: { kind: "none" }, operations: [op] }
    return { ...connect(), connect, source, op, calls }
}

test("offline preflight binds session, approved inputs, exact operation and current workspace version", async t => {
    const { actions, api, store, bind, source, op, calls } = await setup(t)
    const { id, request, other } = bind(source)
    const write = api.describe(id).apiActions!
    assert.deepEqual(write[0]?.inputs.map(i => i.key), ["text"])
    for (const patch of [{ actionId: "other" }, { revision: 5 }, { inputs: {} },
        { inputs: { ...inputs, method: "replace" } }]) {
        assert.throws(() => actions.prepare({ ...request, ...patch }, session))
    }
    for (const bad of [operation({ id: "submit" }), { ...op, enabled: false }]) {
        const item = bind({ ...source, operations: [bad] })
        assert.throws(() => actions.prepare(item.request, session))
    }
    const review = actions.prepare(request, session)
    assert.deepEqual(review.values, { ...inputs, ...op.constants })
    assert.equal(review.target, source.endpoint + op.path)
    const claim = { ...request, ticket: review.ticket, confirmed: true as const }
    await assert.rejects(actions.confirm(claim, "other", current))
    await assert.rejects(actions.confirm({ ...claim, inputs: { text: "changed" } }, session, current))
    await assert.rejects(actions.confirm(claim, session, () => { throw Error("logged out") }))
    assert.throws(() => actions.cancel(claim, "other"))
    actions.cancel(claim, session)
    await assert.rejects(actions.confirm(claim, session, current))
    const ticket = actions.prepare(request, session)
    const w = store.requireWorkspace(request.workspaceId)
    store.update(w.id, w.revision, { ...w.document, title: "新版本" })
    await assert.rejects(actions.confirm({ ...claim, ticket: ticket.ticket }, session, current))
    const another = actions.prepare(other, session)
    const now = t.mock.method(Date, "now", () => another.expiresAt)
    await assert.rejects(actions.confirm({ ...claim, ...other, ticket: another.ticket }, session, current))
    now.mock.restore()
    const changed = actions.prepare(other, session)
    api.save({ source: { ...source, operations: [{ ...op, constants: { method: "other" } }] }, revision: 1 }, id)
    await assert.rejects(actions.confirm({ ...claim, ...other, ticket: changed.ticket }, session, current))
    assert.deepEqual(calls, [])
})

test("atomic claims consume earlier tickets across workspaces and repeated confirmations return one receipt", async t => {
    const { bind, actions, source, calls, storage } = await setup(t)
    const { id, request, other } = bind(source)
    const copy = bind(source)
    const claim = { ...request, ticket: actions.prepare(request, session).ticket, confirmed: true as const }
    const rival = { ...other, ticket: actions.prepare(other, "B").ticket, confirmed: true as const }
    const first = actions.confirm(claim, session, current)
    const replay = await actions.confirm(claim, session, current)
    assert.equal(replay.state, "dispatching")
    assert.throws(() => actions.prepare(copy.request, session))
    assert.throws(() => actions.prepare({ ...other, inputs: { text: "changed" } }, "B"))
    assert.throws(() => actions.assertMutable(request.workspaceId))
    assert.equal(actions.usesDatasource(id), true)
    const receipt = await first
    assert.equal(receipt.state, "succeeded")
    await assert.rejects(actions.confirm(rival, "B", current))
    assert.deepEqual(await actions.confirm(claim, session, current), receipt)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.key, receipt.id)
    assert.deepEqual(JSON.parse(calls[0]!.body), { method: "private-fixed", ...inputs })
    assert.deepEqual(actions.history(request.workspaceId), [receipt])
    const ledger = JSON.stringify(storage.db.prepare("SELECT * FROM api_dispatch").all())
    assert.ok(!ledger.includes(claim.ticket) && !ledger.includes(source.endpoint))
    assert.doesNotMatch(ledger + JSON.stringify(receipt), /private-/)
    assert.equal(actions.usesDatasource(id), false)
})

test("uncertain delivery and HTTP 202 stay blocked until manually verified, including after restart", async t => {
    let accepted = false
    const { storage, sources, connect, actions, bind, source, calls } = await setup(t, reply => {
        if (accepted) reply.writeHead(202).end()
        else reply.destroy()
    })
    const { request, other, id } = bind(source)
    const { ticket } = actions.prepare(request, session)
    const receipt = await actions.confirm({ ...request, ticket, confirmed: true }, session, current)
    assert.equal(receipt.state, "unknown")
    assert.throws(() => actions.prepare(other, session))
    storage.db.prepare("UPDATE api_dispatch SET state='dispatching' WHERE id=?").run(receipt.id)
    actions.recover()
    assert.equal(actions.history(request.workspaceId)[0]?.state, "dispatching")
    assert.throws(() => actions.resolve({ workspaceId: request.workspaceId, id: receipt.id, outcome: "failed", verified: true }))
    assert.throws(() => actions.prepare(other, session))
    storage.db.prepare("INSERT INTO api_executors (dispatch,pid,instance) VALUES (?,?,?)").run(receipt.id, process.pid, "departed")
    await sources.close()
    storage.close()
    const next = connect().actions
    assert.deepEqual(next.history(request.workspaceId), [receipt])
    assert.equal(next.usesDatasource(id), true)
    assert.throws(() => next.prepare(request, "B"))
    const verify = { workspaceId: request.workspaceId, id: receipt.id, outcome: "failed" as const, verified: true as const }
    assert.throws(() => next.resolve({ ...verify, workspaceId: other.workspaceId }))
    assert.equal(next.resolve(verify).verified, true)
    assert.throws(() => next.resolve(verify))
    accepted = true
    const check = next.prepare(other, "B")
    const queued = await next.confirm({ ...other, ticket: check.ticket, confirmed: true }, "B", current)
    assert.equal(queued.state, "accepted")
    assert.throws(() => next.prepare(request, session))
    assert.equal(next.resolve({ workspaceId: other.workspaceId, id: queued.id, outcome: "succeeded", verified: true }).state, "succeeded")
    assert.equal(next.usesDatasource(id), false)
    assert.equal(calls.length, 2)
})

test("GraphQL mutations only run on confirmation and errors never become successful receipts", async t => {
    const sdl = "type Query { check: Boolean } type Mutation { submit(text: String!): Boolean! }"
    const schema = buildSchema(sdl)
    let fail = false
    const { bind, actions, calls, source } = await setup(t, (reply, raw) => {
        const { query, variables } = JSON.parse(raw)
        const result = graphqlSync({ schema, source: query, variableValues: variables,
            rootValue: { submit() { if (fail) throw Error("private-error"); return true } } })
        reply.end(JSON.stringify(result))
    })
    const discovered = importGraphql(sdl)
    const { request } = bind({ ...source, engine: "graphql", schema: discovered.schema,
        operations: discovered.operations.map(op => ({ ...op, enabled: true })) })
    for (const state of ["succeeded", "unknown"]) {
        const review = actions.prepare(request, session)
        assert.equal(review.method, "Mutation")
        assert.equal(calls.length, fail ? 1 : 0)
        const receipt = await actions.confirm({ ...request, ticket: review.ticket, confirmed: true }, session, current)
        assert.equal(receipt.state, state)
        assert.doesNotMatch(JSON.stringify(receipt), /private-/)
        assert.match(calls.at(-1)!.body, /mutation Shuriva/)
        fail = true
    }
})

test("lost completion writes are isolated as unknown and cannot be retried", async t => {
    const { bind, actions, storage, calls, source } = await setup(t)
    const { request } = bind(source)
    const review = actions.prepare(request, session)
    storage.db.exec(`CREATE TRIGGER fail_completion BEFORE UPDATE OF state ON api_dispatch
        WHEN new.state='succeeded' BEGIN SELECT RAISE(FAIL, 'disk failure'); END`)
    const claim = { ...request, ticket: review.ticket, confirmed: true as const }
    const receipt = await actions.confirm(claim, session, current)
    assert.equal(receipt.state, "unknown")
    assert.throws(() => actions.prepare(request, session))
    assert.deepEqual(await actions.confirm(claim, session, current), receipt)
    assert.equal(calls.length, 1)
})

test("opening the same directory preserves live reviews and cannot take over a running dispatch", async t => {
    const { bind, source, calls, actions, connect, storage } = await setup(t)
    const { request } = bind(source)
    const ticket = actions.prepare(request, session).ticket
    const second = connect().actions
    const claim = { ...request, ticket, confirmed: true as const }
    const first = actions.confirm(claim, session, current)
    second.recover()
    const active = await second.confirm(claim, session, current)
    assert.equal(active.state, "dispatching")
    assert.throws(() => second.resolve({ id: active.id, workspaceId: request.workspaceId, verified: true, outcome: "failed" }))
    const receipt = await first
    assert.equal(receipt.state, "succeeded")
    assert.deepEqual(second.history(request.workspaceId), [receipt])
    assert.equal(calls.length, 1)
    assert.equal(storage.db.prepare("SELECT 1 FROM api_executors").get(), undefined)
    const orphan = actions.prepare(request, session).ticket
    storage.db.prepare("UPDATE api_executors SET instance='previous-process'").run()
    second.recover()
    await assert.rejects(actions.confirm({ ...claim, ticket: orphan }, session, current))
    assert.equal(calls.length, 1)
})
