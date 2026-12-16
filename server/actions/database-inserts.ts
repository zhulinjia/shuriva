import { timingSafeEqual } from "node:crypto"
import type { ReconcileInsert } from "../../shared/schemas/database.js"
import type { Mutation } from "../datasources/sql/mutation.js"
import type { WritePlan } from "../datasources/sql/write-plan.js"
import { ServiceError } from "../errors.js"
import type { Storage } from "../storage.js"

type Conflict = { id: string; state: "executing" | "unknown"; count: number; created: number }
type ReviewContext = { target: string; rows: string[]; stamp: string; session: string; table: string }

function stale(): never {
    throw new ServiceError("conflict", "待核对记录、权限或工作台已变化，请重新预览。", "insert_review_stale")
}

// Use actual bound values. SQL spelling, column order, workspace and authorization revisions are not row identity.
export function insertFingerprints(storage: Storage, datasourceId: string, mutation: Mutation, plan: WritePlan) {
    if (mutation.operation !== "insert") return
    const fields = mutation.columns.map((name, index) => ({ name, index }))
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    return mutation.rows.map((_, i) => {
        const row = fields.map(({ name, index }) => [name, plan.change.parameters[i * fields.length + index]])
        return storage.fingerprint(JSON.stringify(["insert-row/v1", datasourceId, mutation.table, row]))
    }).sort()
}

// Owned by DatabaseLedger. All issuance, claims and resolutions run in its immediate transactions.
export class DatabaseInserts {
    constructor(private readonly store: Storage) {
        store.db.exec(`
            CREATE TABLE IF NOT EXISTS database_insert_rows (
                approval TEXT NOT NULL REFERENCES database_approvals(id) ON DELETE CASCADE,
                position INTEGER NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY (approval, position)
            );
            CREATE INDEX IF NOT EXISTS database_insert_overlap ON database_insert_rows(fingerprint, approval);
            CREATE INDEX IF NOT EXISTS database_insert_target ON database_approvals(target, state) WHERE operation='insert';
            CREATE TABLE IF NOT EXISTS database_insert_reviews (
                approval TEXT PRIMARY KEY REFERENCES database_approvals(id) ON DELETE CASCADE,
                reviewer TEXT NOT NULL, outcome TEXT NOT NULL, reviewed INTEGER NOT NULL
            )
        `)
    }

    private conflict(target: string, rows: string[]) {
        // Old interrupted approvals have no retained input. Protect their table until explicitly reconciled by ID.
        return this.store.db.prepare<[string, string], Conflict>(`
            SELECT id, state, count, created FROM database_approvals a
            WHERE a.target=? AND a.operation='insert' AND a.state IN ('executing','unknown')
                AND (NOT EXISTS (SELECT 1 FROM database_insert_rows WHERE approval=a.id)
                    OR EXISTS (SELECT 1 FROM database_insert_rows WHERE approval=a.id
                        AND fingerprint IN (SELECT value FROM json_each(?))))
            ORDER BY created, id LIMIT 1
        `).get(target, JSON.stringify(rows))
    }

    assertAvailable(target: string, rows: string[]) {
        const hit = this.conflict(target, rows)
        if (!hit) return
        if (hit.state === "executing") {
            throw new ServiceError("conflict", "相同记录正在新增，请先查询上次执行状态。", "insert_executing")
        }
        throw new ServiceError("conflict", "上次新增结果未知，请先核对原数据库。", "insert_unresolved")
    }

    // A browser can lose both replies even when the server recorded success. Flag a repeat during receipt retention.
    priorInsertAt(target: string, rows: string[]) {
        return this.store.db.prepare<[string, string], { updated: number }>(`
            SELECT a.updated FROM database_insert_rows r JOIN database_approvals a ON a.id=r.approval
            WHERE a.target=? AND a.state IN ('succeeded','reviewed_present')
              AND r.fingerprint IN (SELECT value FROM json_each(?))
            ORDER BY a.updated DESC LIMIT 1
        `).get(target, JSON.stringify(rows))?.updated
    }

    register(executionId: string, rows: string[]) {
        const insert = this.store.db.prepare("INSERT INTO database_insert_rows VALUES (?,?,?)")
        rows.forEach((fingerprint, i) => insert.run(executionId, i, fingerprint))
    }

    retireOverlaps(target: string, rows: string[], except: string) {
        this.store.db.prepare(`
            UPDATE database_approvals SET state='expired', proposal=NULL, updated=?
            WHERE target=? AND operation='insert' AND state='pending' AND id<>?
            AND id IN (SELECT approval FROM database_insert_rows WHERE fingerprint IN (SELECT value FROM json_each(?)))
        `).run(Date.now(), target, except, JSON.stringify(rows))
    }

    private unresolved({ target, rows }: ReviewContext) {
        const hit = this.conflict(target, rows)
        if (!hit || hit.state !== "unknown") stale()
        const prior = this.store.db.prepare<[string], { fingerprint: string }>(
            "SELECT fingerprint FROM database_insert_rows WHERE approval=? ORDER BY position").all(hit.id)
        if (prior.length && (hit.count !== rows.length || prior.length !== rows.length || prior.some((entry, i) => entry.fingerprint !== rows[i]))) {
            throw new ServiceError("conflict", "与结果未知的批次存在重复记录，请按上次完整批次核对。", "insert_batch_overlap")
        }
        return { executionId: hit.id, createdAt: hit.created, count: hit.count, legacy: !prior.length }
    }

    private token(context: ReviewContext, executionId: string, expiresAt: number) {
        return this.store.fingerprint(JSON.stringify(["insert-review/v1", context.session, context.stamp, executionId, expiresAt]))
    }

    review(context: ReviewContext) {
        const item = this.unresolved(context)
        const expiresAt = Date.now() + 300000
        return { ...item, expiresAt, reviewToken: this.token(context, item.executionId, expiresAt) }
    }

    reconcile(context: ReviewContext, receipt: ReconcileInsert) {
        const { executionId, expiresAt, reviewToken, outcome } = receipt
        const item = this.unresolved(context)
        const expected = this.token(context, executionId, expiresAt)
        if (!receipt.confirmed || receipt.tableConfirmation !== context.table ||
            item.executionId !== executionId || item.legacy && receipt.legacyConfirmation !== executionId ||
            Date.now() >= expiresAt || reviewToken.length !== expected.length ||
            !timingSafeEqual(Buffer.from(expected), Buffer.from(reviewToken))) stale()
        const now = Date.now()
        if (!this.store.db.prepare(`
            UPDATE database_approvals SET state=?,updated=? WHERE id=? AND state='unknown' AND operation='insert'
        `).run("reviewed_" + outcome, now, executionId).changes) stale()
        this.store.db.prepare("INSERT INTO database_insert_reviews VALUES (?,?,?,?)")
            .run(executionId, context.session, outcome, now)
        this.retireOverlaps(context.target, context.rows, executionId)
        return { executionId, outcome }
    }
}
