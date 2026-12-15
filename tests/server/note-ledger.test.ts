import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { NoteLedger, type LedgerInput } from "../../server/actions/note-ledger.js"
import { createStorage } from "../../server/storage.js"

const snapshot = { before: "previous private note", version: 7, fingerprint: "schema fingerprint" }

function fixture(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "shuriva-ledger-"))
    let storage = createStorage(dir)
    t.after(() => {
        storage.close()
        rmSync(dir, { recursive: true, force: true })
    })
    assert.equal(NoteLedger.exists(storage), false)
    const ledger = new NoteLedger(storage)
    assert.equal(NoteLedger.exists(storage), true)
    const input: LedgerInput = {
        workspaceId: randomUUID(), revision: 2, actionId: "note", sourceId: randomUUID(), resourceId: "physical-resource",
        table: "sensitive-table", key: 76238261, session: "private session hash", policy: "private policy",
        idempotencyKey: randomUUID(), note: "updated private note",
    }
    function restart() {
        storage.close()
        storage = createStorage(dir)
        assert.equal(NoteLedger.exists(storage), true)
        const reopened = new NoteLedger(storage)
        reopened.recoverPending()
        return reopened
    }
    return { input, ledger, db: storage.db, restart }
}

test("a confirmation binds the original snapshot, session and complete intent, survives a restart and dispatches once", (t) => {
    const { input, ledger, db, restart } = fixture(t)
    const prepared = ledger.prepare(input, snapshot)
    const { executionId, confirmation } = prepared
    assert.equal(ledger.get(executionId).status.state, "prepared")
    assert.deepEqual(ledger.prepare(input, { ...snapshot }), prepared)
    for (const change of [{ version: 8 }, { before: null }, { fingerprint: "changed" }]) {
        assert.throws(() => ledger.prepare(input, { ...snapshot, ...change }), { reason: "action_confirmation_conflict" })
    }
    for (const field of Object.keys(input) as (keyof LedgerInput)[]) {
        const changed = { ...input, [field]: typeof input[field] === "number" ? input[field] + 1 : randomUUID() }
        assert.throws(() => ledger.claim(changed, confirmation), { code: "conflict" })
        assert.throws(() => ledger.cancel(changed, confirmation), { code: "conflict" })
        if (field !== "idempotencyKey") assert.throws(() => ledger.prepare(changed, snapshot), { reason: "idempotency_conflict" })
    }
    assert.throws(() => ledger.claim(input, "0".repeat(64)), { reason: "action_confirmation_conflict" })
    const persisted = JSON.stringify([
        db.prepare("SELECT * FROM note_intents").all(),
        db.prepare("SELECT * FROM note_executions").all(),
        db.prepare("SELECT * FROM note_audit").all(),
    ])
    for (const secret of [input.session, input.resourceId, input.policy, input.table, input.note, input.idempotencyKey,
        snapshot.before, snapshot.fingerprint, confirmation]) assert.ok(!persisted.includes(secret))
    const resumed = restart()
    assert.deepEqual(resumed.prepare(input, snapshot), prepared)
    const claim = resumed.claim(input, confirmation)
    assert.ok(claim.dispatch)
    assert.equal(claim.receipt.executionId, executionId)
    assert.equal(claim.receipt.version, 7)
    assert.deepEqual(claim.snapshot, snapshot)
    const info = resumed.get(executionId)
    assert.deepEqual(info.receipt, claim.receipt)
    assert.ok(!("session" in info) && !("note" in info) && !("snapshot" in info))
    assert.deepEqual(resumed.claim(input, confirmation), { dispatch: false, status: { executionId, state: "dispatching" } })
    assert.equal(resumed.cancel(input, confirmation).state, "dispatching")
    const status = resumed.finish(executionId, "succeeded")
    assert.deepEqual(status, { executionId, state: "succeeded" })
    assert.deepEqual(resumed.claim(input, confirmation), { dispatch: false, status })
    assert.deepEqual(resumed.finish(executionId, "failed"), status)
})

test("cancel and expiration consume the confirmation, never grant a dispatch and eventually leave only keyed digests", (t) => {
    const { input, ledger, db } = fixture(t)
    const now = Date.now()
    t.mock.timers.enable({ apis: ["Date"], now })
    const first = ledger.prepare(input, snapshot)
    const cancelled = ledger.cancel(input, first.confirmation)
    assert.equal(cancelled.state, "cancelled")
    assert.deepEqual(ledger.claim(input, first.confirmation), { dispatch: false, status: cancelled })
    assert.equal(ledger.auditCheck(first.executionId, true).state, "cancelled")
    const second = { ...input, idempotencyKey: randomUUID() }
    const { executionId, confirmation, expiresAt } = ledger.prepare(second, { ...snapshot, before: null })
    t.mock.timers.setTime(expiresAt)
    assert.deepEqual(ledger.claim(second, confirmation), { dispatch: false, status: { executionId, state: "expired" } })
    assert.equal(db.prepare("SELECT 1 FROM note_executions WHERE snapshot IS NOT NULL").get(), undefined)
    t.mock.timers.tick(8 * 86400_000)
    assert.throws(() => ledger.get(executionId), { code: "not_found" })
    assert.equal(db.prepare("SELECT 1 FROM note_executions").get(), undefined)
    assert.throws(() => ledger.prepare(input, snapshot), { reason: "receipt_expired" })
    assert.throws(() => ledger.claim(second, confirmation), { reason: "receipt_expired" })
    assert.throws(() => ledger.prepare({ ...second, note: "changed" }, snapshot), { reason: "idempotency_conflict" })
    assert.ok(db.prepare("SELECT 1 FROM note_audit").get())
    t.mock.timers.tick(90 * 86400_000)
    ledger.recoverPending()
    assert.equal(db.prepare("SELECT 1 FROM note_audit").get(), undefined)
    assert.deepEqual(db.prepare("SELECT count(*) AS n FROM note_intents").get(), { n: 2 })
})

test("the physical row lock spans workspaces, source aliases and sessions and survives interruption and retention", (t) => {
    const { input, ledger, restart } = fixture(t)
    const other = { ...input, workspaceId: randomUUID(), sourceId: randomUUID(), session: randomUUID(), idempotencyKey: randomUUID() }
    const a = ledger.prepare(input, snapshot)
    const b = ledger.prepare(other, snapshot)
    assert.ok(ledger.claim(input, a.confirmation).dispatch)
    assert.throws(() => ledger.claim(other, b.confirmation), { reason: "action_pending" })
    assert.equal(ledger.usesDatasource(input.sourceId), true)
    assert.equal(ledger.usesDatasource(other.sourceId), false)
    assert.throws(() => ledger.assertMutable(input.workspaceId), { reason: "action_pending" })
    ledger.assertMutable(other.workspaceId)
    const resumed = restart()
    assert.equal(resumed.get(a.executionId).status.state, "unknown")
    assert.equal(resumed.finish(a.executionId, "failed").state, "unknown")
    assert.throws(() => resumed.claim(other, b.confirmation), { reason: "action_pending" })
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 100 * 86400_000 })
    const pending = resumed.auditCheck(a.executionId, false)
    assert.equal(pending.state, "unknown")
    assert.deepEqual(resumed.claim(input, a.confirmation), { dispatch: false, status: pending })
    const next = { ...other, idempotencyKey: randomUUID() }
    assert.throws(() => resumed.prepare(next, { ...snapshot, version: 8 }), { reason: "action_pending" })
    const separate = { ...other, key: 123, idempotencyKey: randomUUID() }
    const unrelated = resumed.prepare(separate, snapshot)
    assert.ok(resumed.claim(separate, unrelated.confirmation).dispatch)
    assert.equal(resumed.finish(unrelated.executionId, "failed").state, "failed")
    assert.equal(resumed.auditCheck(a.executionId, true).state, "succeeded")
    assert.equal(resumed.usesDatasource(input.sourceId), false)
    resumed.assertMutable(input.workspaceId)
    assert.ok(resumed.prepare(next, { ...snapshot, version: 8 }))
})

test("a missing dispatch audit rolls back the permit, and a lost local result stays locked through failed checks", (t) => {
    const { input, ledger, db } = fixture(t)
    const { executionId, confirmation } = ledger.prepare(input, snapshot)
    db.exec(`CREATE TRIGGER unavailable BEFORE INSERT ON note_audit BEGIN SELECT RAISE(IGNORE); END`)
    assert.throws(() => ledger.claim(input, confirmation), { reason: "action_storage_unavailable" })
    assert.equal(ledger.get(executionId).status.state, "prepared")
    db.exec("DROP TRIGGER unavailable")
    assert.throws(db.transaction(() => ledger.claim(input, confirmation)), /Cannot dispatch/)
    assert.ok(ledger.claim(input, confirmation).dispatch)
    assert.equal(db.inTransaction, false)
    db.exec(`CREATE TRIGGER unavailable BEFORE INSERT ON note_audit BEGIN SELECT RAISE(ABORT, 'failure'); END`)
    const unknown = ledger.finish(executionId, "succeeded")
    assert.equal(unknown.state, "unknown")
    assert.deepEqual(ledger.get(executionId).status, unknown)
    assert.deepEqual(ledger.claim(input, confirmation), { dispatch: false, status: unknown })
    assert.throws(() => ledger.auditCheck(executionId, true), { reason: "action_storage_unavailable" })
    assert.equal(ledger.usesDatasource(input.sourceId), true)
    db.exec("DROP TRIGGER unavailable")
    assert.deepEqual(ledger.auditCheck(executionId, false), unknown)
    assert.equal(ledger.auditCheck(executionId, true).state, "succeeded")
    assert.equal(ledger.usesDatasource(input.sourceId), false)
    assert.deepEqual(db.prepare("SELECT event, state, affected FROM note_audit ORDER BY id").all(), [
        { event: "prepared", state: "prepared", affected: 0 },
        { event: "dispatching", state: "dispatching", affected: null },
        { event: "unverified", state: "unknown", affected: null },
        { event: "verified", state: "succeeded", affected: 1 },
    ])
})

test("a failed success write records unknown, and even old dispatch evidence is retained until verification", (t) => {
    const { input, ledger, db } = fixture(t)
    const { executionId, confirmation } = ledger.prepare(input, snapshot)
    assert.ok(ledger.claim(input, confirmation).dispatch)
    db.exec(`CREATE TRIGGER lost_result BEFORE UPDATE ON note_executions WHEN NEW.state = 'succeeded'
        BEGIN SELECT RAISE(IGNORE); END`)
    assert.equal(ledger.finish(executionId, "succeeded").state, "unknown")
    db.exec("DROP TRIGGER lost_result")
    assert.deepEqual(db.prepare("SELECT state, retire_at FROM note_executions").get(), { state: "unknown", retire_at: null })
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 100 * 86400_000 })
    assert.equal(ledger.auditCheck(executionId, false).state, "unknown")
    assert.deepEqual(db.prepare("SELECT actor, event FROM note_audit ORDER BY id").all(), [
        { actor: "admin:1", event: "prepared" },
        { actor: "admin:1", event: "dispatching" },
        { actor: "admin:1", event: "unknown" },
        { actor: "local-operator", event: "unverified" },
    ])
    assert.equal(ledger.auditCheck(executionId, true).state, "succeeded")
})
