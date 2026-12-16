import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { promisify } from "node:util"
import { DatabaseLedger } from "../../server/actions/database-ledger.js"
import { createStorage } from "../../server/storage.js"
import { databasePreviewSchema, grantResultSchema, insertReviewSchema } from "../../shared/schemas/database.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

// Use a separate process so the owner's liveness is checked by the OS. The child exits normally.
const peer = `
    import assert from "node:assert/strict"
    import { createStorage } from "./server/storage.ts"
    import { DatabaseLedger } from "./server/actions/database-ledger.ts"
    const [action, directory] = process.argv.slice(1)
    const {session, executionId, token} = JSON.parse(process.env.TEST_APPROVAL)
    const storage = createStorage(directory)
    try {
        const ledger = new DatabaseLedger(storage)
        ledger.recover()
        if (action === "claim" || action === "hold") {
            ledger.claim({ executionId, token, confirmed: true }, session)
            ledger.assertExecuting(executionId)
        } else {
            assert.throws(() => ledger.assertExecuting(executionId))
        }
        assert.equal(ledger.status(executionId, session).state, "executing")
        if (action === "hold") {
            console.log("claimed")
            process.stdin.resume()
            await new Promise(resolve => process.stdin.once("end", resolve))
        }
    } finally { storage.close() }
`

function startPeer(action: "claim" | "recover" | "hold", directory: string, session: string, executionId: string, token?: string) {
    return promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", peer, action, directory], {
        cwd: new URL("../../", import.meta.url),
        env: { ...process.env, TEST_APPROVAL: JSON.stringify({ session, executionId, token }) },
    })
}

async function pending(t: TestContext) {
    const { storage } = await createFixture(t)
    const ledger = new DatabaseLedger(storage)
    const session = randomUUID()
    const datasourceId = randomUUID()
    const rows = [storage.fingerprint("fixture-row")]
    const issue = () => ledger.issue({
        input: { datasourceId, sql: "INSERT INTO records(name) VALUES ('fixture-row')" },
        operation: "insert", table: "records", count: 1, highRisk: false, stamp: "test", digest: "test", insertRows: rows,
    }, session, () => {})
    const { executionId, token } = issue()
    const otherProcess = (action: "claim" | "recover") =>
        startPeer(action, storage.dataDir, session, executionId, action === "claim" ? token : undefined)
    const review = () => ledger.reviewInsert(datasourceId, "records", rows, "test", session)
    // Inspect persistence without calling status(), which may itself recover abandoned executions.
    const persisted = () => storage.db.prepare("SELECT state FROM database_approvals WHERE id=?").pluck().get(executionId)
    return { ledger, executionId, token, session, otherProcess, issue, review, persisted, storage }
}

test("a second process cannot recover a live insert or take over its confirmation", async t => {
    const { ledger, executionId, token, session, otherProcess, issue, review } = await pending(t)
    ledger.claim({ executionId, token, confirmed: true }, session)
    await otherProcess("recover")
    assert.equal(ledger.status(executionId, session).state, "executing")
    assert.throws(issue, { reason: "insert_executing" })
    assert.throws(review, { reason: "insert_review_stale" })
    ledger.assertExecuting(executionId)
    ledger.transition(executionId, "executing", "succeeded")
    assert.equal(ledger.status(executionId, session).state, "succeeded")
    assert.throws(() => ledger.assertExecuting(executionId))
})

test("a missing receipt after the owner exits becomes unknown and still blocks duplicate inserts", async t => {
    const { ledger, executionId, session, otherProcess, issue, review } = await pending(t)
    await otherProcess("claim")
    ledger.recover()
    assert.equal(ledger.status(executionId, session).state, "unknown")
    assert.throws(() => ledger.assertExecuting(executionId))
    assert.throws(issue, { reason: "insert_unresolved" })
    assert.equal(review().executionId, executionId)
})

test("recovery keeps its own live executor but identifies a prior instance with the same PID", async t => {
    const { storage, ledger, executionId, session, token, persisted } = await pending(t)
    ledger.claim({ executionId, token, confirmed: true }, session)
    ledger.recover()
    assert.equal(persisted(), "executing")
    ledger.assertExecuting(executionId)
    const replaced = storage.db.prepare("UPDATE database_executors SET instance=? WHERE approval=? AND pid=?")
    assert.equal(replaced.run(randomUUID(), executionId, process.pid).changes, 1)
    ledger.recover()
    assert.equal(persisted(), "unknown")
    assert.throws(() => ledger.assertExecuting(executionId))
})

test("opening a PID-only executor table preserves legacy ownership and tracks new instances", async t => {
    const { directory } = await createFixture(t)
    const storage = createStorage(join(directory, "legacy-ledger"))
    try {
        const { db } = storage
        const legacy = randomUUID()
        const session = randomUUID()
        db.exec("CREATE TABLE database_executors (approval TEXT PRIMARY KEY, pid INTEGER NOT NULL)")
        db.prepare("INSERT INTO database_executors (approval, pid) VALUES (?, ?)").run(legacy, process.pid)
        const ledger = new DatabaseLedger(storage)
        const owner = db.prepare("SELECT approval, pid, instance FROM database_executors WHERE approval=?")
        assert.deepEqual(owner.get(legacy), { approval: legacy, pid: process.pid, instance: null })
        // Attach the corresponding interrupted approval after the ledger creates its other tables.
        db.prepare(`
            INSERT INTO database_approvals (id, actor, secret, source, operation, target, signature, count,
                state, proposal, created, expires, updated)
            VALUES (?, ?, 'old', ?, 'insert', 'old-target', 'old', 1, 'executing', NULL, 0, 0, 0)
        `).run(legacy, session, randomUUID())
        ledger.recover()
        assert.equal(ledger.status(legacy, session).state, "executing")
        const { executionId, token } = ledger.issue({
            input: { datasourceId: randomUUID(), sql: "INSERT INTO records(name) VALUES ('new')" },
            operation: "insert", table: "records", count: 1, highRisk: false, stamp: "test", digest: "test",
            insertRows: [storage.fingerprint("new")],
        }, session, () => {})
        ledger.claim({ executionId, token, confirmed: true }, session)
        const reopened = new DatabaseLedger(storage)
        reopened.recover()
        reopened.assertExecuting(executionId)
        assert.equal(reopened.status(legacy, session).state, "executing")
        assert.deepEqual(owner.get(legacy), { approval: legacy, pid: process.pid, instance: null })
    } finally { storage.close() }
})

for (const trigger of ["status", "issue"]) {
    test(`a running instance recovers a departed owner during ${trigger} without waiting for a restart`, async t => {
        const { ledger, executionId, session, otherProcess, issue, persisted, review } = await pending(t)
        await otherProcess("claim")
        assert.equal(persisted(), "executing")
        if (trigger === "status") {
            assert.equal(ledger.status(executionId, session).state, "unknown")
        } else {
            assert.throws(issue, { reason: "insert_unresolved" })
        }
        assert.equal(persisted(), "unknown")
        assert.equal(review().executionId, executionId)
    })
}

test("a standalone SQL insert protects its source from deletion until the departed owner's result is reviewed", async t => {
    const { app, storage, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const datasourceId = await createSource(cookie, "orders", createSqliteFile("active", []))
    const headers = { ...WRITE_HEADERS, cookie }
    const remove = () => app.inject({ method: "DELETE", url: "/api/datasources/" + datasourceId, headers })
    const assertPending = async () => {
        const blocked = await remove()
        assert.equal(blocked.statusCode, 409, blocked.body)
        assert.equal(blocked.json().code, "database_operation_pending")
    }
    const post = (action: string, payload: object) => app.inject({
        method: "POST", url: "/api/database/" + action, headers, payload,
    })
    const table = { datasourceId, table: "records" }
    const { revision, snapshot } = grantResultSchema.parse((await post("grant", table)).json())
    const authorized = await post("authorize", {
        ...table, revision, snapshot, confirmed: true, grant: { operations: ["insert"], columns: ["name"], maxRows: 1 },
    })
    assert.equal(authorized.statusCode, 200, authorized.body)
    const input = { datasourceId, sql: "INSERT INTO records(name) VALUES ('pending')" }
    const { executionId, token } = databasePreviewSchema.parse((await post("prepare", input)).json())
    const owner = storage.db.prepare<[string], { actor: string }>("SELECT actor FROM database_approvals WHERE id=?").get(executionId)
    assert.ok(owner)
    const writer = startPeer("hold", storage.dataDir, owner.actor, executionId, token)
    try {
        assert.ok(writer.child.stdout)
        await Promise.race([once(writer.child.stdout, "data"), writer])
        assert.equal((await post("status", { executionId })).json().state, "executing")
        await assertPending()
    } finally {
        writer.child.stdin?.end()
        await writer
    }
    assert.equal((await post("status", { executionId })).json().state, "unknown")
    await assertPending()
    const { reviewToken, expiresAt } = insertReviewSchema.parse((await post("insert-review", input)).json())
    const reviewed = await post("reconcile", {
        input, reviewToken, expiresAt, executionId, confirmed: true, outcome: "absent", tableConfirmation: table.table,
    })
    assert.equal(reviewed.statusCode, 200, reviewed.body)
    assert.equal((await remove()).statusCode, 200)
})
