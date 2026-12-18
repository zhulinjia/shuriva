import { instance, ownerExited } from "./execution-owner.js"
import { randomBytes, randomUUID } from "node:crypto"
import {
    apiConfirmSchema, apiPrepareSchema, apiResolveSchema, apiReviewSchema,
    type ApiCancel, type ApiConfirm, type ApiPrepare, type ApiReceipt, type ApiResolve, type ApiReview,
} from "../../shared/schemas/api-action.js"
import type { StoredWorkspace } from "../../shared/schemas/workspace-response.js"
import type { ApiWriter } from "../datasources/module.js"
import { ServiceError } from "../errors.js"
import { apiActionHash } from "../api-action-hash.js"
import type { Storage } from "../storage.js"
import type { ApiValues } from "../../shared/schemas/api-source.js"

type TransferSnapshot = { inputs: ApiValues; proof: string; expiresAt?: number; assertCurrent(): void }

const lifetime = 5 * 60_000
const pending = "state IN ('dispatching','unknown','accepted')"
const conflict = "((datasource_id = ? AND operation_id = ?) OR target_hash = ?)"
type Row = {
    id: string
    workspace_id: string
    action_id: string
    encrypted_name: string
    input_hash: string
    approval_hash: string
    state: "prepared" | ApiReceipt["state"]
    created_at: number
    expires_at: number
    verified_at: number | null
}

function invalidTicket(): never {
    throw new ServiceError("conflict", "操作确认已过期或信息有变，请重新核对。")
}

function blocked(): never {
    throw new ServiceError("conflict", "有操作正在提交或等待核对，请先查看操作记录。")
}

export class ApiActions {
    constructor(private readonly storage: Storage, private readonly prepareWrite: ApiWriter,
        private readonly workspace: (id: string) => StoredWorkspace) {
        this.hash = apiActionHash(storage)
        storage.db.exec(`CREATE TABLE IF NOT EXISTS api_executors (
            dispatch TEXT PRIMARY KEY REFERENCES api_dispatch(id) ON DELETE CASCADE,
            pid INTEGER NOT NULL, instance TEXT NOT NULL
        )`)
    }

    private readonly hash: ReturnType<typeof apiActionHash>

    private markOwner(id: string) {
        this.storage.db.prepare("INSERT OR REPLACE INTO api_executors (dispatch,pid,instance) VALUES (?,?,?)")
            .run(id, process.pid, instance)
    }

    private caller(session: string) {
        if (!session) throw new ServiceError("unauthorized", "请重新登录。")
        return this.hash("session", session)
    }

    private inputHash(input: ApiPrepare) {
        return this.hash("input", input.workspaceId, input.revision, input.actionId, input.transfer,
            Object.keys(input.inputs).sort().map(key => [key, input.inputs[key]]))
    }

    private plan(input: ApiPrepare, snapshot?: TransferSnapshot) {
        if (!!input.transfer !== !!snapshot?.proof) invalidTicket()
        snapshot?.assertCurrent()
        const saved = this.workspace(input.workspaceId)
        if (saved.id !== input.workspaceId || saved.revision !== input.revision) invalidTicket()
        const binding = saved.document.apiActions?.find(action => action.id === input.actionId)
        if (!binding) throw new ServiceError("forbidden", "没有可执行的已保存操作。")
        const plan = this.prepareWrite(binding, snapshot?.inputs ?? input.inputs, snapshot?.proof)
        const { targetHash, approval } = plan
        const keys = [binding.datasourceId, binding.operationId, targetHash] as const
        if (this.storage.db.prepare("SELECT 1 FROM api_dispatch WHERE " + pending + " AND " + conflict).get(...keys)) blocked()
        return { plan, keys, approval }
    }

    prepare(raw: ApiPrepare, session: string, snapshot?: TransferSnapshot): ApiReview {
        const input = apiPrepareSchema.safeParse(raw)
        if (!input.success) throw new ServiceError("invalid_input", "请核对操作和输入。")
        const user = this.caller(session)
        return this.storage.db.transaction(() => {
            const { plan, keys, approval } = this.plan(input.data, snapshot)
            const { review: summary } = plan
            const now = Date.now()
            const id = randomUUID()
            const expiresAt = Math.min(now + lifetime, snapshot?.expiresAt ?? Infinity)
            if (expiresAt <= now) invalidTicket()
            const review = apiReviewSchema.parse({ ticket: randomBytes(32).toString("base64url"), expiresAt,
                ...summary })
            this.storage.db.prepare("DELETE FROM api_dispatch WHERE state='prepared' AND expires_at <= ?").run(now)
            this.storage.db.prepare(`INSERT INTO api_dispatch
                (id,workspace_id,workspace_revision,action_id,datasource_id,operation_id,target_hash,encrypted_name,
                 ticket_hash,session_hash,input_hash,approval_hash,state,created_at,expires_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'prepared',?,?)`).run(
                id, input.data.workspaceId, input.data.revision, input.data.actionId, ...keys, this.storage.seal(summary.operationName),
                this.hash("ticket", review.ticket), user, this.inputHash(input.data), approval, now, review.expiresAt)
            this.markOwner(id)
            return review
        }).immediate()
    }

    cancel(input: ApiCancel, session: string) {
        const result = this.storage.db.prepare<[string, string], { workspace_id: string }>(
            "DELETE FROM api_dispatch WHERE state='prepared' AND ticket_hash=? AND session_hash=? RETURNING workspace_id")
            .get(this.hash("ticket", input.ticket), this.caller(session))
        if (!result) invalidTicket()
        return result.workspace_id
    }

    private confirmation(input: ApiConfirm, session: string) {
        const row = this.storage.db.prepare<[string, string], Row>("SELECT * FROM api_dispatch WHERE ticket_hash=? AND session_hash=?")
            .get(this.hash("ticket", input.ticket), this.caller(session))
        if (!row || row.input_hash !== this.inputHash(input) || row.state === "prepared" && row.expires_at <= Date.now()) invalidTicket()
        return row
    }

    // Reject stale, unrelated and replayed tickets before reading an external source again.
    beforeTransfer(input: ApiConfirm, session: string) {
        const row = this.confirmation(input, session)
        if (row.state !== "prepared") return this.receipt(row)
    }

    private claim(input: ApiConfirm, session: string, assertCurrent: () => void, snapshot?: TransferSnapshot) {
        const db = this.storage.db
        return db.transaction(() => {
            assertCurrent()
            const row = this.confirmation(input, session)
            if (row.state !== "prepared") return { receipt: this.receipt(row) }
            const { plan, keys, approval } = this.plan(input, snapshot)
            if (row.approval_hash !== approval) invalidTicket()
            const now = Date.now()
            const result = db.prepare(`UPDATE api_dispatch SET state='dispatching', created_at=?
                WHERE id=? AND state='prepared' AND expires_at>?`).run(now, row.id, now)
            if (!result.changes) invalidTicket()
            this.markOwner(row.id)
            // Any earlier simultaneous review must not become valid again after a fast success.
            db.prepare("DELETE FROM api_dispatch WHERE state='prepared' AND " + conflict).run(...keys)
            return { id: row.id, dispatch: plan.dispatch }
        }).immediate()
    }

    async confirm(raw: ApiConfirm, session: string, assertCurrent: () => void, snapshot?: TransferSnapshot,
        progress?: { dispatched?: boolean }): Promise<ApiReceipt> {
        const input = apiConfirmSchema.safeParse(raw)
        if (!input.success) invalidTicket()
        const claim = this.claim(input.data, session, assertCurrent, snapshot)
        if (claim.receipt) return claim.receipt
        if (progress) progress.dispatched = true
        // Commit the claim before sending. Do not tie delivery to the browser connection or retry on exceptions.
        const state = await claim.dispatch(claim.id)
        const db = this.storage.db
        const settle = db.transaction((outcome: ApiReceipt["state"]) => {
            db.prepare("UPDATE api_dispatch SET state=? WHERE id=? AND state='dispatching'").run(outcome, claim.id)
            db.prepare("DELETE FROM api_executors WHERE dispatch=?").run(claim.id)
        })
        try {
            settle.immediate(state)
        } catch {
            // If this update also fails, the durable dispatching row still blocks retries until recovery.
            settle.immediate("unknown")
        }
        return this.get(claim.id)
    }

    recover() {
        const { db } = this.storage
        db.transaction(() => {
            db.prepare("DELETE FROM api_dispatch WHERE state='prepared' AND expires_at <= ?").run(Date.now())
            const active = db.prepare<[], { id: string; state: string; pid: number | null; instance: string | null }>(`
                SELECT d.id, d.state, e.pid, e.instance FROM api_dispatch d
                LEFT JOIN api_executors e ON e.dispatch=d.id WHERE d.state IN ('prepared','dispatching')
            `).all()
            for (const row of active) {
                if (!ownerExited(row.pid, row.instance)) continue
                if (row.state === "prepared") db.prepare("DELETE FROM api_dispatch WHERE id=?").run(row.id)
                else {
                    db.prepare("UPDATE api_dispatch SET state='unknown' WHERE id=?").run(row.id)
                    db.prepare("DELETE FROM api_executors WHERE dispatch=?").run(row.id)
                }
            }
        }).immediate()
    }

    private receipt(row: Row): ApiReceipt {
        if (row.state === "prepared") invalidTicket()
        const operationName = this.storage.open(row.encrypted_name)
        if (typeof operationName !== "string") invalidTicket()
        return { id: row.id, workspaceId: row.workspace_id, actionId: row.action_id, operationName,
            state: row.state, createdAt: row.created_at, ...(row.verified_at && { verified: true }) }
    }

    private get(id: string) {
        const row = this.storage.db.prepare<[string], Row>("SELECT * FROM api_dispatch WHERE id=?").get(id)
        if (!row) invalidTicket()
        return this.receipt(row)
    }

    history(workspaceId: string): ApiReceipt[] {
        this.workspace(workspaceId)
        const db = this.storage.db
        const open = db.prepare<[string], Row>("SELECT * FROM api_dispatch WHERE workspace_id=? AND " + pending).all(workspaceId)
        const done = db.prepare<[string], Row>(`SELECT * FROM api_dispatch WHERE workspace_id=?
            AND state IN ('succeeded','failed') ORDER BY created_at DESC LIMIT 100`).all(workspaceId)
        return [...open, ...done].map(row => this.receipt(row)).sort((a, b) => b.createdAt - a.createdAt)
    }

    resolve(raw: ApiResolve): ApiReceipt {
        const input = apiResolveSchema.safeParse(raw)
        if (!input.success) invalidTicket()
        const { workspaceId, id, outcome } = input.data
        return this.storage.db.transaction(() => {
            this.workspace(workspaceId)
            const update = this.storage.db.prepare(`UPDATE api_dispatch SET state=?, verified_at=?
                WHERE workspace_id=? AND id=? AND state IN ('accepted','unknown')`).run(outcome, Date.now(), workspaceId, id)
            if (!update.changes) invalidTicket()
            return this.get(id)
        }).immediate()
    }

    assertMutable(workspaceId: string) {
        if (this.storage.db.prepare("SELECT 1 FROM api_dispatch WHERE workspace_id=? AND " + pending).get(workspaceId)) blocked()
    }

    usesDatasource(id: string) {
        return !!this.storage.db.prepare("SELECT 1 FROM api_dispatch WHERE datasource_id=? AND " + pending).get(id)
    }
}
