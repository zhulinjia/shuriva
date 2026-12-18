import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { DatabaseLedger } from "../../server/actions/database-ledger.js"
import {
    databasePreviewSchema, databaseStatusSchema, grantResultSchema, type DatabasePreview, type WriteGrant,
} from "../../shared/schemas/database.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const single = "INSERT INTO records(name,status) VALUES ('first','active')"
const batch = single + ",('second','active')"
const grant: WriteGrant = { operations: ["insert"], columns: ["name", "status"], maxRows: 4 }

function approve({ executionId, token, highRisk, table }: DatabasePreview) {
    return { executionId, token, confirmed: true, ...(highRisk && { tableConfirmation: table }) }
}

async function setup(t: TestContext) {
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const path = createSqliteFile("active", [])
    const datasourceId = await createSource(cookie, "orders", path)
    const ledger = new DatabaseLedger(storage)
    const read = () => {
        const db = new Database(path, { readonly: true })
        try { return db.prepare("SELECT name FROM records ORDER BY id").pluck().all() } finally { db.close() }
    }
    const input = (sql: string) => ({ datasourceId, sql })
    const post = (action: string, payload: object, session = cookie) => app.inject({
        method: "POST", url: "/api/database/" + action, headers: { ...WRITE_HEADERS, cookie: session }, payload,
    })
    async function authorize(revision: string | null = null, session = cookie) {
        const { snapshot } = (await post("grant", { datasourceId, table: "records" }, session)).json()
        const response = await post("authorize", { datasourceId, table: "records", grant, revision, confirmed: true, snapshot }, session)
        assert.equal(response.statusCode, 200, response.body)
        return grantResultSchema.parse(response.json()).revision
    }
    const revision = await authorize()
    async function prepare(sql: string, session = cookie) {
        const response = await post("prepare", input(sql), session)
        assert.equal(response.statusCode, 200, response.body)
        return databasePreviewSchema.parse(response.json())
    }
    async function execute(preview: DatabasePreview, session = cookie) {
        const result = await post("execute", approve(preview), session)
        assert.equal(result.statusCode, 200, result.body)
        assert.equal(databaseStatusSchema.parse(result.json()).state, "succeeded")
    }
    async function recover(preview: DatabasePreview, committed = true) {
        if (committed) await execute(preview)
        // Simulate a crash before the receipt is recorded. Only touch the isolated app ledger.
        const lost = storage.db.prepare("UPDATE database_approvals SET state='executing', proposal=NULL WHERE id=? AND state=?")
            .run(preview.executionId, committed ? "succeeded" : "pending")
        assert.equal(lost.changes, 1)
        storage.db.prepare("INSERT INTO database_executors VALUES (?,?,?)").run(preview.executionId, process.pid, "departed")
        ledger.recover()
        const response = await post("status", { executionId: preview.executionId })
        assert.equal(response.statusCode, 200, response.body)
        assert.equal(databaseStatusSchema.parse(response.json()).state, "unknown")
    }
    async function blocked(sql: string, session = cookie) {
        const response = await post("prepare", input(sql), session)
        assert.equal(response.statusCode, 409)
        assert.equal(response.json().code, "insert_unresolved")
        assert.doesNotMatch(response.body, /token|first|second/i)
    }
    async function review(sql: string, preview: DatabasePreview, session = cookie) {
        const response = await post("insert-review", input(sql), session)
        assert.equal(response.statusCode, 200, response.body)
        const { executionId, reviewToken, expiresAt, table, source, createdAt, count } = response.json()
        assert.equal(executionId, preview.executionId)
        assert.equal(table, preview.table)
        assert.equal(count, preview.count)
        assert.equal(source, preview.source)
        assert.ok(createdAt && expiresAt > Date.now())
        assert.ok(typeof reviewToken === "string" && reviewToken.length && reviewToken !== preview.token)
        return { input: input(sql), executionId, reviewToken, expiresAt, confirmed: true, tableConfirmation: table }
    }
    return { storage, post, read, input, login, prepare, execute, recover, blocked, review, authorize, revision }
}

test("a recovered INSERT fences overlapping rows across column order, batches, sessions and renewed grants", async t => {
    const { login, authorize, revision, prepare, recover, blocked, read } = await setup(t)
    await recover(await prepare(batch))
    assert.deepEqual(read(), ["first", "second"])
    await blocked(batch)
    await blocked("INSERT INTO records(status,name) VALUES ('active','second'), ('active','first')")
    await blocked(single)
    await blocked("INSERT INTO records(name,status) VALUES ('other','active'), ('second','active')")
    const next = await login()
    await blocked(single, next)
    assert.notEqual(await authorize(revision, next), revision)
    await blocked(single, next)
    const independent = await prepare("INSERT INTO records(name,status) VALUES ('other','active')", next)
    assert.equal(independent.count, 1)
    assert.deepEqual(read(), ["first", "second"])
})

test("an overlapping ticket issued before the lost receipt cannot submit another INSERT", async t => {
    const { post, prepare, read, recover } = await setup(t)
    const old = await prepare(single)
    await recover(await prepare(batch))
    const replay = await post("execute", approve(old))
    assert.deepEqual(read(), ["first", "second"])
    assert.equal(replay.statusCode, 409)
})

test("present reconciliation requires its own session, exact receipt and explicit confirmation and never writes", async t => {
    const { login, post, input, prepare, read, recover, blocked, review } = await setup(t)
    const original = await prepare(batch)
    await recover(original)
    const other = await login()
    const ticket = { ...await review(batch, original, other), outcome: "present" }
    const foreign = await post("reconcile", ticket)
    assert.ok([400, 403, 404, 409].includes(foreign.statusCode))
    for (const patch of [
        { legacyConfirmation: ticket.executionId }, { reviewToken: randomUUID() }, { executionId: randomUUID() }, { expiresAt: ticket.expiresAt + 1 },
        { confirmed: false }, { tableConfirmation: "another" }, { input: input("INSERT INTO records(name,status) VALUES ('other','active')") },
    ]) {
        const rejected = await post("reconcile", { ...ticket, ...patch }, other)
        assert.ok([400, 403, 404, 409].includes(rejected.statusCode), rejected.body)
    }
    await blocked(single, other)
    const accepted = await post("reconcile", ticket, other)
    assert.equal(accepted.statusCode, 200, accepted.body)
    assert.deepEqual(accepted.json(), { executionId: original.executionId, outcome: "present" })
    const replay = await post("reconcile", { ...ticket, outcome: "absent" }, other)
    assert.ok([403, 404, 409].includes(replay.statusCode))
    const next = await prepare(single, other)
    assert.notEqual(next.executionId, original.executionId)
    assert.deepEqual(read(), ["first", "second"])
})

test("expired review cannot clear an absent INSERT, and fresh reconciliation only permits a new approval", async t => {
    const { post, prepare, execute, recover, read, blocked, review } = await setup(t)
    const original = await prepare(single)
    await recover(original, false)
    const ticket = { ...await review(single, original), outcome: "absent" }
    const clock = t.mock.method(Date, "now", () => ticket.expiresAt + 1)
    try {
        const expired = await post("reconcile", ticket)
        assert.ok([400, 403, 409].includes(expired.statusCode))
    } finally { clock.mock.restore() }
    await blocked(single)
    const accepted = await post("reconcile", { ...await review(single, original), outcome: "absent" })
    assert.equal(accepted.statusCode, 200, accepted.body)
    assert.deepEqual(accepted.json(), { executionId: original.executionId, outcome: "absent" })
    const next = await prepare(single)
    assert.notEqual(next.executionId, original.executionId)
    assert.notEqual(next.token, original.token)
    assert.deepEqual(read(), [])
    await execute(next)
    assert.deepEqual(read(), ["first"])
})

test("a committed insert with a lost client response is identified on the next preview", async t => {
    const { post, read, prepare, execute } = await setup(t)
    const first = await prepare(single)
    assert.equal(first.highRisk, false)
    await execute(first)
    const repeated = await prepare("INSERT INTO records(status,name) VALUES ('active','first')")
    assert.ok(repeated.priorInsertAt)
    assert.equal(repeated.highRisk, true)
    const withoutTable = await post("execute", { executionId: repeated.executionId, token: repeated.token, confirmed: true })
    assert.equal(withoutTable.statusCode, 403)
    assert.deepEqual(read(), ["first"])
    assert.equal((await prepare("INSERT INTO records(name,status) VALUES ('another','active')")).highRisk, false)
})

test("resolving a partial batch is forbidden and an outstanding review expires on reauthorization", async t => {
    const { post, input, review, prepare, recover, blocked, authorize, revision } = await setup(t)
    const ticket = await prepare(batch)
    await recover(ticket, false)
    const partial = await post("insert-review", input(single))
    assert.equal(partial.statusCode, 409)
    assert.equal(partial.json().code, "insert_batch_overlap")
    const record = await review(batch, ticket)
    await authorize(revision)
    assert.equal((await post("reconcile", { ...record, outcome: "absent" })).statusCode, 409)
    await blocked(single)
})

for (const retained of [0, 1]) {
    test("incomplete batch evidence blocks reconciliation and unrelated inserts with " + retained + " row retained", async t => {
        const { storage, post, prepare, recover, read, input, blocked, review } = await setup(t)
        const original = await prepare(batch)
        await recover(original)
        const ticket = await review(batch, original)
        storage.db.prepare("DELETE FROM database_insert_rows WHERE approval=? AND position>=?").run(original.executionId, retained)
        await blocked("INSERT INTO records(name,status) VALUES ('other','active')")
        assert.equal((await post("insert-review", input(batch))).statusCode, 409)
        assert.equal((await post("reconcile", { ...ticket, outcome: "absent" })).statusCode, 409)
        await blocked(single)
        assert.deepEqual(read(), ["first", "second"])
    })
}
