import { instance, ownerExited } from "./execution-owner.js"
import { DatabaseInserts } from "./database-inserts.js"
import { DATABASE_HISTORY_LIMIT, type DatabaseHistory } from "../../shared/schemas/database-history.js"
import type { ReconcileInsert } from "../../shared/schemas/database.js"
import { randomUUID } from "node:crypto"
import { databaseStatusSchema, writeGrantSchema, type DatabaseApproval, type DatabaseStatus, type GrantInput, type DatabaseInput } from "../../shared/schemas/database.js"
import { ServiceError } from "../errors.js"
import type { Storage } from "../storage.js"

type Intent = {
    input: DatabaseInput
    stamp: string
    digest: string
    count: number
    highRisk: boolean
    table: string
    operation: string
    insertRows?: string[]
}
type Entry = {
    state: DatabaseStatus["state"]
    expires: number
    count: number
    secret: string
    proposal: string | null
}

function stale(): never { throw new ServiceError("conflict", "授权已失效或已使用，请核对执行状态。") }

export class DatabaseLedger {
    private readonly inserts: DatabaseInserts

    constructor(private readonly storage: Storage) {
        storage.db.pragma("synchronous = FULL")
        storage.db.exec(`
            CREATE TABLE IF NOT EXISTS database_grants (
                resource TEXT PRIMARY KEY, revision TEXT NOT NULL, config TEXT, binding TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS database_approvals (
                id TEXT PRIMARY KEY, actor TEXT NOT NULL, secret TEXT NOT NULL, source TEXT NOT NULL,
                operation TEXT NOT NULL, target TEXT NOT NULL, signature TEXT NOT NULL,
                count INTEGER NOT NULL, state TEXT NOT NULL, proposal TEXT,
                created INTEGER NOT NULL, expires INTEGER NOT NULL, updated INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS database_executors (
                approval TEXT PRIMARY KEY REFERENCES database_approvals(id) ON DELETE CASCADE,
                pid INTEGER NOT NULL, instance TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS database_workspace_history (
                approval TEXT PRIMARY KEY REFERENCES database_approvals(id) ON DELETE CASCADE,
                workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                kind TEXT NOT NULL CHECK(kind IN ('form','sql')), metadata_revision INTEGER NOT NULL,
                grant_revision TEXT NOT NULL, created INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS database_history_by_workspace ON database_workspace_history(workspace_id, created);
            CREATE INDEX IF NOT EXISTS database_open_tasks ON database_approvals(source, state)
                WHERE state IN ('executing','unknown')
        `)
        this.inserts = new DatabaseInserts(storage)
    }

    recover() {
        this.recoverInterrupted()
        this.sweep()
    }

    usesDatasource(id: string, passwordOnly = false) {
        return !!this.storage.db.prepare(`
            SELECT 1 FROM database_approvals WHERE source=? AND state IN ('executing','unknown')
                AND (state='executing' OR (operation='insert' AND ?=0)) LIMIT 1
        `).get(id, Number(passwordOnly))
    }

    private recoverInterrupted() {
        const { db } = this.storage
        db.transaction(() => {
            const running = db.prepare<[], { id: string; pid: number | null; instance: string | null }>(`
                SELECT a.id, e.pid, e.instance FROM database_approvals a
                LEFT JOIN database_executors e ON e.approval=a.id WHERE a.state='executing'
            `).all()
            for (const row of running) if (ownerExited(row.pid, row.instance)) this.transition(row.id, "executing", "unknown")
        }).immediate()
    }

    private sweep() {
        const now = Date.now()
        this.storage.db.prepare("UPDATE database_approvals SET state='expired', proposal=NULL, updated=expires WHERE state='pending' AND expires<=?").run(now)
        this.storage.db.prepare("DELETE FROM database_approvals WHERE updated<? AND state NOT IN ('executing','unknown')").run(now - 90 * 86400000)
    }

    private key(id: string, table: string) { return this.storage.fingerprint(JSON.stringify([id, table])) }

    grant(id: string, table: string) {
        const row = this.storage.db.prepare<[string], { revision: string; config: string | null; binding: string }>(
            "SELECT revision, config, binding FROM database_grants WHERE resource=?").get(this.key(id, table))
        return { revision: row?.revision ?? null, binding: row?.binding, grant: row?.config ?
            writeGrantSchema.parse(this.storage.open(row.config)) : null }
    }

    authorize(input: GrantInput, binding: string) {
        const { datasourceId, table, grant } = input
        return this.storage.db.transaction(() => {
            if (input.revision !== this.grant(datasourceId, table).revision) stale()
            const revision = randomUUID()
            this.storage.db.prepare("INSERT OR REPLACE INTO database_grants (resource,revision,config,binding) VALUES (?,?,?,?)")
                .run(this.key(datasourceId, table), revision, grant ? this.storage.seal(grant) : null, binding)
            return { revision, grant }
        }).immediate()
    }

    reviewInsert(id: string, table: string, rows: string[], stamp: string, session: string) {
        return this.inserts.review({ target: this.key(id, table), table, rows, stamp, session })
    }

    reconcileInsert(receipt: ReconcileInsert, table: string, rows: string[], stamp: string, session: string, check: () => void) {
        return this.storage.db.transaction(() => {
            check()
            const target = this.key(receipt.input.datasourceId, table)
            return this.inserts.reconcile({ target, table, rows, stamp, session }, receipt)
        }).immediate()
    }

    issue(intent: Intent, session: string, check: () => void, metadata?: number) {
        // Commit recovery even if this new request is rejected for overlapping an unresolved INSERT.
        if (intent.insertRows) this.recoverInterrupted()
        return this.storage.db.transaction(() => {
            check()
            this.sweep()
            const target = this.key(intent.input.datasourceId, intent.table)
            if (intent.insertRows) this.inserts.assertAvailable(target, intent.insertRows)
            const priorInsertAt = intent.insertRows && this.inserts.priorInsertAt(target, intent.insertRows)
            const highRisk = intent.highRisk || priorInsertAt !== undefined
            const ticket = this.issueTicket({ ...intent, highRisk }, session)
            if (intent.input.workspace) {
                if (metadata === undefined) stale()
                const kind = "sql" in intent.input ? "sql" : "form"
                const linked = this.storage.db.prepare(`
                    INSERT INTO database_workspace_history (approval, workspace_id, kind, metadata_revision, grant_revision, created)
                    SELECT a.id, ?, ?, ?, g.revision, a.created FROM database_approvals a
                    JOIN database_grants g ON g.resource=a.target AND g.config IS NOT NULL WHERE a.id=?
                `).run(intent.input.workspace.id, kind, metadata, ticket.executionId)
                if (!linked.changes) stale()
            }
            if (intent.insertRows) this.inserts.register(ticket.executionId, intent.insertRows)
            return { ...ticket, highRisk, priorInsertAt }
        }).immediate()
    }

    private issueTicket(intent: Intent, session: string) {
        const executionId = randomUUID()
        const token = randomUUID()
        const now = Date.now()
        const expiresAt = now + 300000
        this.storage.db.prepare("INSERT INTO database_approvals VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
            .run(executionId, session, this.storage.fingerprint(token), intent.input.datasourceId, intent.operation,
                this.key(intent.input.datasourceId, intent.table), this.storage.fingerprint(JSON.stringify(intent)),
                intent.count, "pending", this.storage.seal({ intent, executionId, session, expiresAt }), now, expiresAt, now)
        return { executionId, token, expiresAt }
    }

    private entry(id: string, session: string) {
        this.sweep()
        const entry = this.storage.db.prepare<[string, string], Entry>(
            "SELECT state, expires, count, secret, proposal FROM database_approvals WHERE id=? AND actor=?").get(id, session)
        if (!entry) throw new ServiceError("not_found", "找不到本次授权。")
        return entry
    }

    status(executionId: string, session: string): DatabaseStatus {
        this.recoverInterrupted()
        const { state, count } = this.entry(executionId, session)
        return databaseStatusSchema.parse({ executionId, state, count })
    }

    history(workspaceId: string, authorized: (source: string, metadata: number) => boolean) {
        this.recover()
        type Entry = DatabaseHistory[number] & { source: string; metadata: number }
        const rows = this.storage.db.prepare<[string], Entry>(`
            SELECT a.id AS executionId, a.state, a.count, a.operation, h.kind, a.created AS createdAt, a.updated AS updatedAt,
                a.source, h.metadata_revision AS metadata
            FROM database_workspace_history h JOIN database_approvals a ON a.id=h.approval
            JOIN database_grants g ON g.resource=a.target AND g.revision=h.grant_revision AND g.config IS NOT NULL
            WHERE h.workspace_id=? ORDER BY h.created DESC, h.rowid DESC
        `).iterate(workspaceId)
        const records: DatabaseHistory = []
        for (const { source, metadata, ...record } of rows) {
            if (authorized(source, metadata)) records.push(record)
            if (records.length === DATABASE_HISTORY_LIMIT) break
        }
        return records
    }

    claim(approval: DatabaseApproval, session: string, cancel = false) {
        const { executionId, token } = approval
        return this.storage.db.transaction(() => {
            const row = this.entry(executionId, session)
            if (row.secret !== this.storage.fingerprint(token) || row.state !== "pending" || !row.proposal) stale()
            const saved = this.storage.open(row.proposal) as { intent: Intent; session: string; executionId: string; expiresAt: number }
            if (saved.session !== session || saved.executionId !== executionId || saved.expiresAt !== row.expires) stale()
            if (!cancel && (!approval.confirmed || (saved.intent.highRisk && approval.tableConfirmation !== saved.intent.table))) {
                throw new ServiceError("forbidden", "请先核对并明确确认本次写入。")
            }
            if (!cancel && saved.intent.operation === "insert") {
                const { input, table, insertRows } = saved.intent
                if (!insertRows?.length) stale()
                const target = this.key(input.datasourceId, table)
                this.inserts.assertAvailable(target, insertRows)
                this.inserts.retireOverlaps(target, insertRows, executionId)
            }
            this.transition(executionId, "pending", cancel ? "cancelled" : "executing")
            if (!cancel) this.storage.db.prepare("INSERT INTO database_executors (approval, pid, instance) VALUES (?, ?, ?)")
                .run(executionId, process.pid, instance)
            return saved
        }).immediate()
    }

    assertExecuting(id: string) {
        const executing = this.storage.db.prepare(`
            SELECT 1 FROM database_approvals a JOIN database_executors e ON e.approval=a.id
            WHERE a.id=? AND a.state='executing' AND e.pid=? AND e.instance=?
        `).get(id, process.pid, instance)
        if (!executing) stale()
    }

    transition(id: string, from: "pending" | "executing", to: DatabaseStatus["state"]) {
        const { db } = this.storage
        db.transaction(() => {
            if (!db.prepare("UPDATE database_approvals SET state=?, proposal=NULL, updated=? WHERE id=? AND state=?")
                .run(to, Date.now(), id, from).changes) stale()
            if (from === "executing") db.prepare("DELETE FROM database_executors WHERE approval=?").run(id)
        }).immediate()
    }
}
