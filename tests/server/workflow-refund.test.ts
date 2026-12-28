import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { cpSync } from "node:fs"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { createStorage } from "../../server/storage.js"
import { createApplication } from "../../server/application.js"
import { workflowFixture, workflowHttp } from "../fixtures/workflow-pilot.js"
import { startRefundSandbox } from "../fixtures/refund-sandbox.js"

async function setup(t: TestContext) {
    const sandbox = await startRefundSandbox()
    t.after(() => sandbox.close())
    const fixture = await workflowFixture(t, sandbox.endpoint)
    const { app, login, post, base, session } = await workflowHttp(fixture)
    fixture.resources.defer(() => app.close())
    const path = base + "refund/refund/"
    const request = () => ({ revision: 1, key: 1, params: { offset: 0 }, idempotencyKey: randomUUID() })
    const prepare = async () => {
        const input = request()
        const response = await post(path + "prepare", input)
        assert.equal(response.statusCode, 200, response.body)
        assert.doesNotMatch(response.body, /internal|不可导出|阿岚|secret|resourceId/)
        const { confirmation, executionId } = response.json()
        return { body: { ...input, confirmation }, executionId }
    }
    const execute = (body: object, cookie = session) => post(path + "execute", body, cookie)
    const status = (id: string) => app.inject({ method: "GET", url: "/api/refund-executions/" + id, headers: { cookie: session } })
    return { ...fixture, sandbox, app, login, post, base, path, request, prepare, execute, status }
}

test("refund authorizes only rows in the displayed page and binds its size to the confirmed action", async t => {
    const f = await setup(t)
    const params = { offset: 1, table: { pageSize: 1 } }
    for (const key of [1, 3]) {
        const denied = await f.post(f.path + "prepare", { ...f.request(), key, params })
        assert.equal(denied.statusCode, 403, denied.body)
    }
    const input = { ...f.request(), key: 2, params }
    const preview = await f.post(f.path + "prepare", input)
    assert.equal(preview.statusCode, 200, preview.body)
    const { confirmation, executionId } = preview.json()
    const body = { ...input, confirmation }
    for (const edit of [{ offset: 1 }, { offset: 1, table: { pageSize: 2 } }]) {
        // Key 2 is still on the page, but the original authorization no longer matches.
        assert.equal((await f.execute({ ...body, params: edit })).statusCode, 409)
    }
    assert.equal(f.sandbox.calls.posts, 0)
    assert.equal((await f.execute(body)).json().state, "accepted")
    assert.equal((await f.status(executionId)).json().state, "accepted")
    assert.equal(f.sandbox.calls.posts, 1)
})

test("refund requires a saved authorized row, a matching session, intent, snapshot and unexpired confirmation", async (t) => {
    const f = await setup(t)
    const { post, path, request, execute } = f
    assert.equal((await post(path + "prepare", { ...request(), url: "http://example.invalid" })).statusCode, 400)
    assert.equal((await post(path + "prepare", { ...request(), key: 3 })).statusCode, 403)
    assert.equal((await post(f.base + "csv/refund/prepare", request())).statusCode, 403)
    const { body, executionId } = await f.prepare()
    assert.equal((await f.status(executionId)).json().state, "prepared")
    assert.equal((await execute({ ...body, key: 2 })).statusCode, 409)
    assert.equal((await execute(body, await f.login())).statusCode, 409)
    f.refunds[0]!.enabled = false
    assert.equal((await execute(body)).statusCode, 403)
    assert.equal((await f.status(executionId)).statusCode, 403)
    assert.equal((await post(f.base + "csv/export/prepare", { revision: 1, idempotencyKey: randomUUID() })).statusCode, 200)
    f.refunds[0]!.enabled = true
    f.db.exec("UPDATE payments SET buyer='更改' WHERE id=1")
    assert.equal((await execute(body)).statusCode, 409)
    const fresh = await f.prepare()
    f.storage.db.exec("UPDATE refund_executions SET expires_at=1")
    assert.equal((await execute(fresh.body)).json().state, "expired")
    assert.deepEqual(f.sandbox.calls, { posts: 0, gets: 0, accepted: 0 })
})

test("only one competing intent dispatches, accepted targets remain locked after receipt cleanup", async (t) => {
    const f = await setup(t)
    const pair = await Promise.all([f.prepare(), f.prepare()])
    const results = await Promise.all(pair.map(({ body }) => f.execute(body)))
    assert.deepEqual(results.map((res) => res.statusCode).sort(), [200, 409])
    const winner = pair[results.findIndex((res) => res.statusCode === 200)]!
    assert.deepEqual((await f.execute(winner.body)).json(), { executionId: winner.executionId, state: "accepted" })
    f.storage.db.exec("UPDATE refund_executions SET retire_at=1 WHERE state='accepted'")
    assert.equal((await f.status(winner.executionId)).statusCode, 403)
    assert.equal((await f.post(f.path + "prepare", f.request())).statusCode, 409)
    const audit = f.storage.db.prepare("SELECT * FROM refund_audit").all()
    assert.doesNotMatch(JSON.stringify(audit), /阿岚|不可导出|buyer|secret|confirmation/)
    assert.deepEqual(f.sandbox.calls, { posts: 1, gets: 0, accepted: 1 })
})

test("a missing dispatch audit prevents delivery, failure to record acceptance requires signed reconciliation", async (t) => {
    const f = await setup(t)
    const { body, executionId } = await f.prepare()
    const db = f.storage.db
    db.exec("CREATE TRIGGER fail BEFORE INSERT ON refund_audit WHEN NEW.event='dispatching' BEGIN SELECT RAISE(IGNORE); END")
    assert.ok((await f.execute(body)).statusCode >= 500)
    assert.equal(f.sandbox.calls.posts, 0)
    db.exec("DROP TRIGGER fail; CREATE TRIGGER lost BEFORE INSERT ON refund_audit WHEN NEW.event='accepted' BEGIN SELECT RAISE(IGNORE); END")
    assert.equal((await f.execute(body)).json().state, "unknown")
    assert.equal((await f.execute(body)).json().state, "unknown")
    assert.equal((await f.status(executionId)).json().state, "accepted")
    assert.deepEqual(f.sandbox.calls, { posts: 1, gets: 1, accepted: 1 })
})

test("restart, lost reply and revoked access only permit the designated local reviewer to resolve the original execution", async (t) => {
    const f = await setup(t)
    f.sandbox.mode = "disconnect"
    const { body, executionId } = await f.prepare()
    assert.equal((await f.execute(body)).json().state, "unknown")
    assert.equal((await f.post(f.path + "prepare", f.request())).statusCode, 409)
    f.refunds[0]!.enabled = false
    assert.equal((await f.status(executionId)).statusCode, 403)
    await f.app.close()
    f.storage.db.exec("UPDATE refund_executions SET state='dispatching'")
    f.storage.close()
    const restored = join(f.directory, "restored")
    cpSync(f.storage.dataDir, restored, { recursive: true, errorOnExist: true, force: false })
    const copy = createStorage(restored)
    f.resources.defer(() => copy.close())
    const services = createApplication(copy, undefined, f.workflows)
    assert.deepEqual(services.workspaces.requireWorkspace(f.saved.id).document, f.saved.document)
    assert.throws(() => services.workspaces.remove(f.saved.id, 1), { reason: "refund_conflict" })
    f.resources.defer(() => services.close())
    services.recover()
    f.sandbox.mode = "missing"
    assert.equal((await services.refunds!.reconcile(executionId)).state, "unknown")
    f.sandbox.mode = "accept"
    assert.equal((await services.refunds!.reconcile(executionId)).state, "accepted")
    assert.deepEqual(f.sandbox.calls, { posts: 1, gets: 2, accepted: 1 })
    assert.equal(copy.db.prepare("SELECT * FROM refund_audit WHERE actor='local-operator'").all().length, 2)
    assert.equal(f.db.prepare("SELECT * FROM payments WHERE buyer='阿岚'").all().length, 1)
})

test("a double audit outage keeps the target locked and can be reconciled in the running process", async (t) => {
    const f = await setup(t)
    const { body, executionId } = await f.prepare()
    f.storage.db.exec(`CREATE TRIGGER lost BEFORE INSERT ON refund_audit WHEN NEW.event IN ('accepted','unknown')
        BEGIN SELECT RAISE(IGNORE); END`)
    assert.equal((await f.execute(body)).json().state, "unknown")
    assert.equal((await f.execute(body)).json().state, "unknown")
    assert.equal((await f.post(f.path + "prepare", f.request())).statusCode, 409)
    f.storage.db.exec("DROP TRIGGER lost")
    assert.equal((await f.status(executionId)).json().state, "accepted")
    assert.deepEqual(f.sandbox.calls, { posts: 1, gets: 1, accepted: 1 })
})

test("signed status follows the authorized record across page boundaries but never a deleted row", async (t) => {
    const f = await setup(t)
    f.sandbox.mode = "disconnect"
    const { body, executionId } = await f.prepare()
    assert.equal((await f.execute(body)).json().state, "unknown")
    f.db.exec("INSERT INTO payments VALUES (0,'new',''),(-1,'new','')")
    assert.equal((await f.post(f.path + "prepare", f.request())).statusCode, 403)
    assert.equal((await f.status(executionId)).json().state, "accepted")
    f.db.exec("DELETE FROM payments WHERE id=1")
    assert.equal((await f.status(executionId)).statusCode, 403)
    assert.deepEqual(f.sandbox.calls, { posts: 1, gets: 1, accepted: 1 })
})

test("unversioned services and noncanonical resource aliases cannot acquire a grant", async (t) => {
    const f = await setup(t)
    const service = f.workflows.refunds!
    const { protocol, ...incomplete } = service
    const invalid = createApplication(f.storage, undefined, { ...f.workflows, refunds: incomplete as typeof service })
    f.resources.defer(() => invalid.close())
    assert.equal(invalid.refunds, undefined)
    assert.deepEqual(invalid.workspaces.requireWorkspace(f.saved.id).enabledActionIds, ["csv"])
    assert.equal(protocol, "idempotent-refund-status-v1")
    const { tables, preferences: { access } } = await invalid.sources.describe(f.sourceId)
    const resourceId = "acdabcca-e1fd-4c1a-ac67-27bc38639bcb"
    const query = f.candidate.queries[0]!
    f.refunds[0]!.resourceId = resourceId
    const valid = createApplication(f.storage, undefined, f.workflows)
    f.resources.defer(() => valid.close())
    const ref = f.candidate.actions[1]!
    valid.catalog.bind(ref, query, tables, access)
    const filters = Array.from({ length: 20 }, () => ({ field: "id", operator: "eq" as const, value: 1 }))
    assert.throws(() => valid.catalog.bind(ref, { ...query, filters }, tables, access))
    f.refunds[0]!.resourceId = resourceId.toUpperCase()
    assert.throws(() => valid.catalog.bind(ref, query, tables, access))
    assert.equal(f.sandbox.calls.posts, 0)
})

test("connection refused before transmission releases the target without falsely reporting a remote rejection", async (t) => {
    const f = await setup(t)
    const { body, executionId } = await f.prepare()
    await f.sandbox.close()
    assert.deepEqual((await f.execute(body)).json(), { executionId, state: "not_sent" })
    assert.equal((await f.status(executionId)).json().state, "not_sent")
    assert.notEqual((await f.prepare()).executionId, executionId)
    assert.equal(f.sandbox.calls.posts, 0)
})

test("a local audit outage before transmission is reconciled locally without waiting for a nonexistent receipt", async (t) => {
    const f = await setup(t)
    const { body, executionId } = await f.prepare()
    await f.sandbox.close()
    f.storage.db.exec("CREATE TRIGGER lost BEFORE INSERT ON refund_audit WHEN NEW.event='not_sent' BEGIN SELECT RAISE(IGNORE); END")
    assert.equal((await f.execute(body)).json().state, "unknown")
    assert.equal((await f.post(f.path + "prepare", f.request())).statusCode, 409)
    f.storage.db.exec("DROP TRIGGER lost")
    assert.deepEqual((await f.status(executionId)).json(), { executionId, state: "not_sent" })
    assert.notEqual((await f.prepare()).executionId, executionId)
    assert.deepEqual(f.sandbox.calls, { posts: 0, gets: 0, accepted: 0 })
})
