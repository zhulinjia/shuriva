import { randomUUID, timingSafeEqual } from "node:crypto"
import type { ActionStatus } from "../../shared/schemas/note-action.js"
import type { NoteReceipt, NoteSnapshot } from "../datasources/note-contracts.js"
import { ServiceError } from "../errors.js"
import { replaySeconds } from "../receipt-storage.js"
import type { Storage } from "../storage.js"
import { noteContextSchema, noteSnapshotSchema } from "./schemas/ledger.js"

export type LedgerInput = {
    workspaceId: string
    revision: number
    actionId: string
    sourceId: string
    resourceId: string
    table: string
    key: number
    session: string
    policy: string
    idempotencyKey: string
    note: string
}

type State = ActionStatus["state"]
type Outcome = "succeeded" | "failed" | "unknown"
type Claim = { dispatch: true; receipt: NoteReceipt; snapshot: NoteSnapshot } | { dispatch: false; status: ActionStatus }
type Execution = {
    execution_id: string
    state: State
    workspace_id: string
    revision: number
    action_id: string
    source_id: string
    target_digest: string
    receipt_digest: string
    confirmation_digest: string
    expires_at: number
    context: string
    snapshot: string | null
}

const actor = "admin:1"
const actionVersion = 1
const confirmationMs = 5 * 60_000
const auditMs = 90 * 24 * 60 * 60_000

function install(storage: Storage) {
    // WAL must sync the dispatch intent before we let the caller start a remote transaction.
    storage.db.pragma("synchronous = FULL")
    storage.db.transaction(() => storage.db.exec(`
        CREATE TABLE IF NOT EXISTS note_intents (
            operation_key TEXT PRIMARY KEY, request_digest TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS note_executions (
            execution_id TEXT PRIMARY KEY, operation_key TEXT UNIQUE NOT NULL REFERENCES note_intents(operation_key),
            workspace_id TEXT NOT NULL, revision INTEGER NOT NULL, action_id TEXT NOT NULL, source_id TEXT NOT NULL,
            policy_digest TEXT NOT NULL, target_digest TEXT NOT NULL, receipt_digest TEXT NOT NULL,
            confirmation_digest TEXT NOT NULL, context TEXT NOT NULL, snapshot TEXT,
            expires_at INTEGER NOT NULL, retire_at INTEGER,
            state TEXT NOT NULL CHECK (state IN ('prepared','dispatching','unknown','succeeded','failed','expired','cancelled')),
            CHECK ((state = 'prepared') = (snapshot IS NOT NULL)),
            CHECK ((state IN ('succeeded','failed','expired','cancelled')) = (retire_at IS NOT NULL))
        );
        CREATE UNIQUE INDEX IF NOT EXISTS note_in_flight ON note_executions(target_digest) WHERE state IN ('dispatching','unknown');
        CREATE INDEX IF NOT EXISTS note_expiry ON note_executions(expires_at) WHERE state = 'prepared';
        CREATE INDEX IF NOT EXISTS note_retirement ON note_executions(retire_at) WHERE retire_at IS NOT NULL;
        CREATE TABLE IF NOT EXISTS note_audit (
            id INTEGER PRIMARY KEY, execution_id TEXT NOT NULL, actor TEXT NOT NULL, created_at INTEGER NOT NULL,
            event TEXT NOT NULL, state TEXT NOT NULL, source_id TEXT NOT NULL, workspace_id TEXT NOT NULL, revision INTEGER NOT NULL,
            action_id TEXT NOT NULL, action_version INTEGER NOT NULL, policy_digest TEXT NOT NULL, target_digest TEXT NOT NULL,
            affected INTEGER
        );
        CREATE INDEX IF NOT EXISTS note_audit_age ON note_audit(created_at);
    `)).immediate()
}

function conflict(): never {
    throw new ServiceError("conflict", "操作已变更或确认无效，请核对原操作状态。", "action_confirmation_conflict")
}

function locked(): never {
    throw new ServiceError("conflict", "有未完成的操作，请先核对执行状态。", "action_pending")
}

/** Local transactions end before returning a dispatch permit. Only one application owns recovery. */
export class NoteLedger {
    readonly #unrecorded = new Set<string>()

    static exists(storage: Storage) {
        return !!storage.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'note_executions'").get()
    }

    constructor(private readonly storage: Storage) {
        install(storage)
    }

    recoverPending(): void {
        this.#write(() => {
            const pending = this.storage.db.prepare<[], Execution>("SELECT * FROM note_executions WHERE state = 'dispatching'").all()
            for (const row of pending) this.#transition(row, "unknown", "interrupted")
        })
        this.#unrecorded.clear()
    }

    prepare(input: LedgerInput, snapshot: NoteSnapshot) {
        return this.#write(() => {
            const { operationKey, requestDigest, prior } = this.#intent(input)
            const target = this.#hash("target", input.resourceId, input.table, input.key)
            const executionId = prior?.execution_id ?? randomUUID()
            const expiresAt = prior?.expires_at ?? Date.now() + confirmationMs
            const digest = this.#receiptDigest(executionId, requestDigest, snapshot)
            const confirmation = this.#hash("confirmation", digest, expiresAt)
            if (prior && (prior.state !== "prepared" || prior.receipt_digest !== digest || expiresAt <= Date.now())) conflict()
            this.#assertFree(target)
            if (!prior) {
                const context = noteContextSchema.parse({
                    executionId, resourceId: input.resourceId, table: input.table, key: input.key,
                    policy: input.policy, version: snapshot.version,
                })
                const db = this.storage.db
                db.prepare("INSERT INTO note_intents (operation_key, request_digest) VALUES (?, ?)").run(operationKey, requestDigest)
                db.prepare(`INSERT INTO note_executions (
                    execution_id, operation_key, workspace_id, revision, action_id, source_id, policy_digest,
                    target_digest, receipt_digest, confirmation_digest, context, snapshot, expires_at, state
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared')`).run(
                    executionId, operationKey, input.workspaceId, input.revision, input.actionId, input.sourceId,
                    this.#hash("policy", input.policy), target, digest, this.#hash("token", confirmation),
                    this.storage.seal(context), this.storage.seal(noteSnapshotSchema.parse(snapshot)), expiresAt,
                )
                this.#audit(executionId, "prepared")
            }
            return { executionId, confirmation, expiresAt }
        })
    }

    claim(input: LedgerInput, confirmation: string): Claim {
        if (this.storage.db.inTransaction) throw new Error("Cannot dispatch before committing the local audit")
        return this.#write<Claim>(() => {
            const { row, requestDigest } = this.#confirmed(input, confirmation)
            if (row.state !== "prepared") return { dispatch: false, status: this.#status(row) }
            this.#assertFree(row.target_digest)
            if (!row.snapshot) conflict()
            const snapshot = noteSnapshotSchema.parse(this.storage.open(row.snapshot))
            if (row.receipt_digest !== this.#receiptDigest(row.execution_id, requestDigest, snapshot)) conflict()
            this.#transition(row, "dispatching")
            const receipt = { executionId: row.execution_id, digest: row.receipt_digest, version: snapshot.version }
            return { dispatch: true, receipt, snapshot }
        })
    }

    cancel(input: LedgerInput, confirmation: string): ActionStatus {
        return this.#write(() => {
            const { row } = this.#confirmed(input, confirmation)
            return row.state === "prepared" ? this.#transition(row, "cancelled") : this.#status(row)
        })
    }

    finish(executionId: string, outcome: Outcome): ActionStatus {
        const record = (result: Outcome) => this.#write(() => {
            const row = this.#find(executionId)
            const status = this.#status(row)
            return status.state === "dispatching" ? this.#transition(row, result) : status
        })
        try {
            return record(outcome)
        } catch (error) {
            if (!(error instanceof ServiceError) || error.code !== "unavailable") throw error
        }
        try {
            return record("unknown")
        } catch {
            // The durable dispatching row still holds the lock. Recovery also treats it as unknown.
            this.#unrecorded.add(executionId)
            return { executionId, state: "unknown" }
        }
    }

    get(executionId: string) {
        return this.#write(() => {
            const row = this.#find(executionId)
            const context = noteContextSchema.parse(this.storage.open(row.context))
            const { resourceId, table, key, version, policy, executionId: contextId } = context
            if (contextId !== executionId || row.target_digest !== this.#hash("target", resourceId, table, key)) conflict()
            return {
                workspaceId: row.workspace_id, revision: row.revision, actionId: row.action_id, sourceId: row.source_id,
                resourceId, table, key, policy, receipt: { executionId, digest: row.receipt_digest, version },
                status: this.#status(row),
            }
        })
    }

    auditCheck(executionId: string, verified: boolean): ActionStatus {
        const result = this.#write(() => {
            const row = this.#find(executionId)
            const status = this.#status(row)
            const event = verified ? "verified" : "unverified"
            if (status.state === "unknown") return this.#transition(row, verified ? "succeeded" : "unknown", event)
            this.#audit(executionId, event)
            return status
        })
        this.#unrecorded.delete(executionId)
        return result
    }

    assertMutable(workspaceId: string): void {
        if (this.storage.db.prepare("SELECT 1 FROM note_executions WHERE workspace_id = ? AND state IN ('dispatching','unknown')")
            .get(workspaceId)) locked()
    }

    usesDatasource(id: string): boolean {
        return !!this.storage.db.prepare("SELECT 1 FROM note_executions WHERE source_id = ? AND state IN ('dispatching','unknown')").get(id)
    }

    #assertFree(target: string) {
        if (this.storage.db.prepare("SELECT 1 FROM note_executions WHERE target_digest = ? AND state IN ('dispatching','unknown')")
            .get(target)) locked()
    }

    #hash(domain: string, ...values: unknown[]) {
        return this.storage.fingerprint(JSON.stringify(["note/v1", domain, ...values]))
    }

    #receiptDigest(id: string, request: string, snapshot: NoteSnapshot) {
        return this.#hash("receipt", id, request, snapshot.version, snapshot.fingerprint, snapshot.before)
    }

    #intent(input: LedgerInput) {
        // Each Storage has its own key. The fixed Community principal, not a browser session, owns the idempotency key.
        const operationKey = this.#hash("intent", actor, input.idempotencyKey)
        const requestDigest = this.#hash("request", operationKey, input.session, input.workspaceId, input.revision,
            input.actionId, actionVersion, input.sourceId, input.resourceId, input.table, input.key, input.policy, input.note)
        const db = this.storage.db
        const known = db.prepare<[string], { request_digest: string }>(
            "SELECT request_digest FROM note_intents WHERE operation_key = ?",
        ).get(operationKey)
        if (known && known.request_digest !== requestDigest) {
            throw new ServiceError("conflict", "此操作标识已用于其他请求。", "idempotency_conflict")
        }
        const prior = known && db.prepare<[string], Execution>("SELECT * FROM note_executions WHERE operation_key = ?").get(operationKey)
        if (known && !prior) throw new ServiceError("conflict", "原操作回执已过期。", "receipt_expired")
        return { operationKey, requestDigest, prior }
    }

    #confirmed(input: LedgerInput, confirmation: string) {
        const { requestDigest, prior } = this.#intent(input)
        if (!prior || !timingSafeEqual(Buffer.from(prior.confirmation_digest), Buffer.from(this.#hash("token", confirmation)))) conflict()
        if (prior.state === "prepared") {
            if (prior.expires_at <= Date.now()) {
                this.#transition(prior, "expired")
                return { row: { ...prior, state: "expired" as const }, requestDigest }
            }
            if (this.#hash("confirmation", prior.receipt_digest, prior.expires_at) !== confirmation ||
                this.#hash("target", input.resourceId, input.table, input.key) !== prior.target_digest) conflict()
        }
        return { row: prior, requestDigest }
    }

    #find(executionId: string) {
        const row = this.storage.db.prepare<[string], Execution>("SELECT * FROM note_executions WHERE execution_id = ?").get(executionId)
        if (!row) throw new ServiceError("not_found", "操作不可用。", "action_unavailable")
        return row
    }

    #status(row: Execution): ActionStatus {
        const state = row.state === "dispatching" && this.#unrecorded.has(row.execution_id) ? "unknown" : row.state
        return { executionId: row.execution_id, state }
    }

    #transition(row: Execution, state: State, event: string = state): ActionStatus {
        const retireAt = state === "dispatching" || state === "unknown" ? null : Date.now() + replaySeconds * 1000
        const updated = this.storage.db.prepare(`UPDATE note_executions SET state = ?, snapshot = NULL, retire_at = ?
            WHERE execution_id = ? AND state = ?`).run(state, retireAt, row.execution_id, row.state)
        if (updated.changes !== 1) throw new Error("Missing note transition")
        this.#audit(row.execution_id, event)
        return { executionId: row.execution_id, state }
    }

    #audit(executionId: string, event: string) {
        const subject = event === "verified" || event === "unverified" ? "local-operator" : actor
        const result = this.storage.db.prepare(`INSERT INTO note_audit (
            execution_id, actor, created_at, event, state, source_id, workspace_id, revision,
            action_id, action_version, policy_digest, target_digest, affected
        ) SELECT execution_id, ?, ?, ?, state, source_id, workspace_id, revision,
            action_id, ?, policy_digest, target_digest,
            CASE WHEN state = 'succeeded' THEN 1 WHEN state IN ('dispatching','unknown') THEN NULL ELSE 0 END
            FROM note_executions WHERE execution_id = ?`).run(subject, Date.now(), event, actionVersion, executionId)
        if (result.changes !== 1) throw new Error("Missing note audit")
    }

    #expire(now: number) {
        const db = this.storage.db
        const expired = db.prepare<[number], Execution>(
            "SELECT * FROM note_executions WHERE state = 'prepared' AND expires_at <= ?",
        ).all(now)
        for (const row of expired) this.#transition(row, "expired")
        // The two keyed digests in note_intents survive retirement. Unknown executions keep their audit indefinitely.
        db.prepare("DELETE FROM note_executions WHERE retire_at <= ?").run(now)
        db.prepare(`DELETE FROM note_audit WHERE created_at <= ? AND execution_id NOT IN (
            SELECT execution_id FROM note_executions WHERE state IN ('dispatching','unknown')
        )`).run(now - auditMs)
    }

    #write<T>(work: () => T): T {
        try {
            // A rejected late request must not roll back retirement of the original receipt.
            this.storage.db.transaction(() => this.#expire(Date.now())).immediate()
            return this.storage.db.transaction(work).immediate()
        } catch (error) {
            if (error instanceof ServiceError) throw error
            throw new ServiceError("unavailable", "无法保存操作记录，请先核对执行状态。", "action_storage_unavailable")
        }
    }
}
