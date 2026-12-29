import { refundOperation } from "../../shared/action-operations.js"
import { randomUUID, timingSafeEqual } from "node:crypto"
import type { RefundConfirm, RefundRequest, RefundStatus } from "../../shared/schemas/workflow.js"
import { ServiceError } from "../errors.js"
import { replaySeconds } from "../receipt-storage.js"
import type { Storage } from "../storage.js"
import { refundRecordSchema, type RefundRecord } from "./schemas/refund-ledger.js"
import type { ActionLocation, RefundReader } from "./workflow-policy.js"
import { unavailable } from "./bindings.js"

type State = RefundStatus["state"]
type Target = Awaited<ReturnType<RefundReader>>
type Row = { execution_id: string; state: State; context: string | null }
type Outcome = "accepted" | "rejected" | "unknown" | "not_sent"
export type RefundExecution = { record: RefundRecord; status: RefundStatus }

function conflict(): never {
    throw new ServiceError("conflict", "申请已提交、已过期或内容有变，请核对原申请。", "refund_conflict")
}

// Accepted means the external service received an application. It never means funds moved.
export class RefundLedger {
    readonly #unrecorded = new Map<string, "not_sent" | "unknown">()

    static exists(storage: Storage) {
        return !!storage.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='refund_executions'").get()
    }

    constructor(private readonly storage: Storage) {
        storage.db.pragma("synchronous = FULL")
        storage.db.exec(`
            CREATE TABLE IF NOT EXISTS refund_executions (
                execution_id TEXT PRIMARY KEY, intent TEXT UNIQUE NOT NULL, target TEXT NOT NULL,
                workspace_id TEXT NOT NULL, source_id TEXT NOT NULL, context TEXT,
                expires_at INTEGER NOT NULL, retire_at INTEGER, state TEXT NOT NULL
                CHECK(state IN ('prepared','dispatching','unknown','accepted','rejected','not_sent','expired'))
            );
            CREATE UNIQUE INDEX IF NOT EXISTS refund_target ON refund_executions(target)
                WHERE state IN ('dispatching','unknown','accepted');
            CREATE INDEX IF NOT EXISTS refund_prepared ON refund_executions(expires_at) WHERE state='prepared';
            CREATE INDEX IF NOT EXISTS refund_cleanup ON refund_executions(retire_at) WHERE retire_at IS NOT NULL;
            CREATE TABLE IF NOT EXISTS refund_audit (
                id INTEGER PRIMARY KEY, execution_id TEXT NOT NULL, actor TEXT NOT NULL, event TEXT NOT NULL, state TEXT NOT NULL,
                workspace_id TEXT NOT NULL, revision INTEGER NOT NULL, action_id TEXT NOT NULL, action_version INTEGER NOT NULL,
                source_id TEXT NOT NULL, target_digest TEXT NOT NULL, policy_digest TEXT NOT NULL, created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS refund_audit_age ON refund_audit(created_at);
        `)
    }

    private hash(kind: string, ...values: unknown[]) {
        return this.storage.fingerprint(JSON.stringify([refundOperation.id, refundOperation.version, kind, ...values]))
    }

    private audit(record: RefundRecord, state: State, event: string, actor = "admin:1") {
        const inserted = this.storage.db.prepare(`INSERT INTO refund_audit (
            execution_id,actor,event,state,workspace_id,revision,action_id,action_version,source_id,target_digest,policy_digest,created_at
        ) VALUES (?,?,?,?,?,?,?,1,?,?,?,?)`).run(record.executionId, actor, event, state, record.location.id, record.input.revision,
            record.location.actionId, record.sourceId, this.target(record), this.hash("policy", record.stamp), Date.now())
        if (inserted.changes !== 1) throw new Error("Missing audit")
    }

    private target(record: RefundRecord) {
        return this.hash("target", record.resourceId, record.input.key)
    }

    private decode(row: Row | undefined): RefundExecution {
        if (!row?.context) unavailable()
        const record = refundRecordSchema.parse(this.storage.open(row.context))
        if (row.execution_id !== record.executionId) unavailable()
        const state = row.state === "dispatching" && this.#unrecorded.has(row.execution_id) ? "unknown" : row.state
        return { record, status: { executionId: row.execution_id, state } }
    }

    private transition(entry: RefundExecution, state: State, event: string = state, actor?: string): RefundStatus {
        const { record, status } = entry
        const retireAt = state === "dispatching" || state === "unknown" ? null : Date.now() + replaySeconds * 1000
        const result = this.storage.db.prepare("UPDATE refund_executions SET state=?, retire_at=? WHERE execution_id=? AND state=?")
            .run(state, retireAt, record.executionId, this.#unrecorded.has(record.executionId) ? "dispatching" : status.state)
        if (result.changes !== 1) conflict()
        this.audit(record, state, event, actor)
        return { executionId: record.executionId, state }
    }

    private write<T>(run: () => T) {
        const db = this.storage.db
        if (db.inTransaction) throw new Error("Nested dispatch transaction")
        try {
            db.transaction(() => {
                const now = Date.now()
                for (const row of db.prepare<[number], Row>("SELECT * FROM refund_executions WHERE state='prepared' AND expires_at<=?").all(now)) {
                    this.transition(this.decode(row), "expired")
                }
                // Keep keyed denial of stale intents and duplicate accepted targets, never expired request parameters.
                db.prepare(`UPDATE refund_executions SET context=NULL,workspace_id='',source_id='',retire_at=NULL
                    WHERE retire_at<=?`).run(now)
                db.prepare(`DELETE FROM refund_audit WHERE created_at<=? AND execution_id NOT IN (
                    SELECT execution_id FROM refund_executions WHERE state IN ('dispatching','unknown')
                )`).run(now - 90 * 86400_000)
            }).immediate()
            return db.transaction(run).immediate()
        } catch (error) {
            if (error instanceof ServiceError) throw error
            throw new ServiceError("unavailable", "无法核对申请记录，请勿重复提交。", "refund_storage_unavailable")
        }
    }

    recoverPending() {
        this.write(() => {
            const rows = this.storage.db.prepare<[], Row>("SELECT * FROM refund_executions WHERE state='dispatching'").all()
            for (const row of rows) this.transition(this.decode(row), "unknown", "interrupted")
        })
        this.#unrecorded.clear()
    }

    private byKey(key: string) {
        return this.storage.db.prepare<[string], Row>("SELECT * FROM refund_executions WHERE intent=?").get(this.hash("intent", "admin:1", key))
    }

    private free(record: RefundRecord) {
        if (this.storage.db.prepare(`SELECT 1 FROM refund_executions WHERE target=? AND state IN ('dispatching','unknown','accepted')`)
            .get(this.target(record))) conflict()
    }

    private confirmation(record: RefundRecord) { return this.hash("confirmation", record) }

    prepare(location: ActionLocation, input: RefundRequest, session: string, target: Target, serviceId: string) {
        return this.write(() => {
            const previous = this.byKey(input.idempotencyKey)
            const prior = previous && this.decode(previous)
            const record = refundRecordSchema.parse({
                input, location, sessionDigest: this.hash("session", session), sourceId: target.sourceId, resourceId: target.resourceId,
                stamp: target.stamp, snapshot: target.snapshot, serviceId,
                executionId: prior?.record.executionId ?? randomUUID(), expiresAt: prior?.record.expiresAt ?? Date.now() + 300_000,
            })
            const confirmation = this.confirmation(record)
            if (prior && (prior.status.state !== "prepared" || confirmation !== this.confirmation(prior.record))) conflict()
            this.free(record)
            if (!prior) {
                const inserted = this.storage.db.prepare(`INSERT INTO refund_executions
                    (execution_id,intent,target,workspace_id,source_id,context,expires_at,state) VALUES (?,?,?,?,?,?,?,'prepared')`)
                    .run(record.executionId, this.hash("intent", "admin:1", input.idempotencyKey), this.target(record),
                        location.id, target.sourceId, this.storage.seal(record), record.expiresAt)
                if (inserted.changes !== 1) conflict()
                this.audit(record, "prepared", "prepared")
            }
            return { confirmation, executionId: record.executionId, expiresAt: record.expiresAt }
        })
    }

    claim(location: ActionLocation, { confirmation, ...input }: RefundConfirm, session: string, target: Target, serviceId: string) {
        return this.write(() => {
            const row = this.byKey(input.idempotencyKey)
            if (!row) conflict()
            const entry = this.decode(row)
            const { record, status } = entry
            const expected = this.confirmation(record)
            const actual = this.confirmation({ ...record, location, input, sessionDigest: this.hash("session", session),
                sourceId: target.sourceId, resourceId: target.resourceId, serviceId, stamp: target.stamp })
            if (expected !== actual || !timingSafeEqual(Buffer.from(expected), Buffer.from(confirmation))) conflict()
            if (status.state !== "prepared") return { ...entry, dispatch: false }
            if (target.snapshot !== record.snapshot || record.expiresAt <= Date.now()) conflict()
            this.free(record)
            return { record, status: this.transition(entry, "dispatching"), dispatch: true }
        })
    }

    command(record: RefundRecord) {
        return { executionId: record.executionId, resourceId: record.resourceId, key: record.input.key, digest: this.hash("command", record) }
    }

    private find(id: string) {
        return this.decode(this.storage.db.prepare<[string], Row>("SELECT * FROM refund_executions WHERE execution_id=?").get(id))
    }

    get(id: string) {
        // No external receipt can exist for a request that never left this process.
        // Retry only the local terminal audit, and retain the durable lock until it commits.
        if (this.#unrecorded.get(id) === "not_sent") {
            const result = this.write(() => {
                const entry = this.find(id)
                return { record: entry.record, status: this.transition(entry, "not_sent") }
            })
            this.#unrecorded.delete(id)
            return result
        }
        return this.write(() => this.find(id))
    }

    finish(id: string, outcome: Outcome, check?: "admin:1" | "local-operator") {
        const persist = (result: Outcome) => this.write(() => {
            const entry = this.find(id)
            if (check && entry.status.state !== "unknown") {
                this.audit(entry.record, entry.status.state, "checked", check)
                return entry.status
            }
            if (!check && entry.status.state !== "dispatching") return entry.status
            return this.transition(entry, result, check ? "checked" : result, check)
        })
        try {
            const status = persist(outcome)
            this.#unrecorded.delete(id)
            return status
        } catch (error) {
            if (check || !(error instanceof ServiceError) || error.code !== "unavailable") throw error
        }
        const fallback = outcome === "not_sent" ? "not_sent" : "unknown"
        try {
            return persist(fallback)
        } catch {
            // The durable dispatching row keeps the target locked until reconciliation commits.
            this.#unrecorded.set(id, fallback)
            return { executionId: id, state: "unknown" as const }
        }
    }

    assertMutable(id: string) {
        if (this.storage.db.prepare("SELECT 1 FROM refund_executions WHERE workspace_id=? AND state IN ('dispatching','unknown')").get(id)) conflict()
    }

    usesDatasource(id: string) {
        return !!this.storage.db.prepare("SELECT 1 FROM refund_executions WHERE source_id=? AND state IN ('dispatching','unknown')").get(id)
    }
}
