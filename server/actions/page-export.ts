import { randomBytes, timingSafeEqual } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import {
    exportOptionsSchema, exportPreviewSchema, type ExportConfirm, type ExportPreparation, type ExportPreview,
    type ExportRequest, type ExportTicket,
} from "../../shared/schemas/workflow.js"
import { ServiceError } from "../errors.js"
import type { Storage } from "../storage.js"
import type { ActionCaller } from "./bindings.js"
import type { ActionLocation, PageReader } from "./workflow-policy.js"

const confirmationMs = 5 * 60_000
const downloadMs = 60_000
const auditMs = 90 * 24 * 60 * 60_000
const maxPending = 64
const maxBytes = 1024 * 1024
const actor = "admin:1"

type Cell = Awaited<ReturnType<PageReader>>["rows"][number][string]
type Grant = {
    location: ActionLocation
    input: ExportRequest
    session: string
    digest: string
    expiresAt: number
}

function changed(): never {
    throw new ServiceError("conflict", "导出范围已变化或确认已失效，请重新预检。", "export_conflict")
}

function unavailable(): never {
    throw new ServiceError("forbidden", "下载已失效，请重新预检。", "export_unavailable")
}

function limitExceeded(): never {
    throw new ServiceError("invalid_input", "当前页导出最多 200 行、1 MiB，请缩小查询范围。", "export_limit")
}

// Quote every field, including the header. Treat formula-like text as text but preserve typed negative numbers.
function csv(columns: string[], values: Cell[][]) {
    let text = "\uFEFF"
    let byteCount = Buffer.byteLength(text)
    for (const row of [columns, ...values]) {
        for (const [index, value] of row.entries()) {
            const cell = String(value ?? "")
            if (byteCount + cell.length > maxBytes) return
            const prefix = typeof value === "string" && /^[\s\p{Cc}\p{Cf}]*[=+@＝＋－＠\t\r\n-]/u.test(cell) ? "'" : ""
            const separator = index === row.length - 1 ? "\r\n" : ","
            const field = `"${prefix}${cell.replaceAll('"', '""')}"${separator}`
            byteCount += Buffer.byteLength(field)
            if (byteCount > maxBytes) return
            text += field
        }
    }
    return { text, byteCount }
}

function sameRequest(grant: Grant, location: ActionLocation, input: ExportRequest, caller: ActionCaller) {
    return grant.session === caller.session && isDeepStrictEqual(grant.location, location) && isDeepStrictEqual(grant.input, input)
}

/** Only constructed for an enabled export pilot. Neither CSV bytes nor reusable credentials are persisted. */
export class PageExport {
    readonly #prepared = new Map<string, Grant & { claimed: boolean }>()
    readonly #tickets = new Map<string, Grant>()
    readonly #cleanup: NodeJS.Timeout
    #closed = false

    constructor(private readonly storage: Storage, private readonly readPage: PageReader) {
        storage.db.exec(`
            CREATE TABLE IF NOT EXISTS export_intents (operation_key TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS export_audit (
                operation_key TEXT NOT NULL REFERENCES export_intents(operation_key),
                event TEXT NOT NULL CHECK (event IN ('prepared','issued','released')),
                actor TEXT NOT NULL, created_at INTEGER NOT NULL, source_id TEXT NOT NULL,
                workspace_id TEXT NOT NULL, revision INTEGER NOT NULL, action_id TEXT NOT NULL, action_version INTEGER NOT NULL,
                policy_digest TEXT NOT NULL, target_digest TEXT NOT NULL, row_count INTEGER NOT NULL, byte_count INTEGER NOT NULL,
                PRIMARY KEY (operation_key, event)
            );
            CREATE INDEX IF NOT EXISTS export_audit_age ON export_audit(created_at);
        `)
        this.#cleanup = setInterval(() => this.#expire(), downloadMs).unref()
    }

    close() {
        this.#closed = true
        clearInterval(this.#cleanup)
        this.#prepared.clear()
        this.#tickets.clear()
    }

    async prepare(location: ActionLocation, input: ExportRequest, caller: ActionCaller): Promise<ExportPreview>
    async prepare(location: ActionLocation, input: ExportRequest, caller: ActionCaller, offerColumns: true | undefined): Promise<ExportPreparation>
    async prepare(location: ActionLocation, input: ExportRequest, caller: ActionCaller, offerColumns?: true): Promise<ExportPreparation> {
        const scope = structuredClone({ location, input })
        const page = await this.#inspect(scope.location, scope.input, caller)
        this.#check(caller)
        if ("options" in page) {
            // An oversized initial page can offer authorized column names but never a confirmation or ticket.
            if (offerColumns && !scope.input.columns) return exportOptionsSchema.parse(page.options)
            limitExceeded()
        }
        this.#expire()
        const key = this.#operationKey(scope.input)
        const prior = this.#prepared.get(key)
        if (prior && (prior.claimed || !sameRequest(prior, scope.location, scope.input, caller) || prior.digest !== page.digest)) changed()
        const grant = prior ?? {
            ...scope, session: caller.session, digest: page.digest, expiresAt: Date.now() + confirmationMs, claimed: false,
        }
        const preview = exportPreviewSchema.parse({ ...page.summary, confirmation: this.#confirmation(grant), expiresAt: grant.expiresAt })
        if (!prior) {
            if (this.#prepared.size + this.#tickets.size >= maxPending) {
                throw new ServiceError("rate_limited", "待确认或下载的导出过多，请稍后重试。", "export_pending")
            }
            this.#audit("prepared", grant, page)
            this.#prepared.set(key, grant)
        }
        return preview
    }

    async execute(location: ActionLocation, { confirmation, ...input }: ExportConfirm, caller: ActionCaller): Promise<ExportTicket> {
        this.#check(caller)
        const key = this.#operationKey(input)
        const grant = this.#prepared.get(key)
        if (!grant || grant.claimed || grant.expiresAt <= Date.now() || !sameRequest(grant, location, input, caller)) changed()
        const expected = Buffer.from(this.#confirmation(grant))
        const supplied = Buffer.from(confirmation)
        if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) changed()
        // Claim before the asynchronous read. A failed recheck requires a new user confirmation.
        grant.claimed = true
        try {
            const page = await this.#inspect(grant.location, grant.input, caller)
            this.#check(caller)
            if ("options" in page) limitExceeded()
            if (grant.expiresAt <= Date.now() || grant.digest !== page.digest) changed()
            this.#audit("issued", grant, page)
            const token = randomBytes(32).toString("hex")
            const expiresAt = Date.now() + downloadMs
            this.#tickets.set(this.#hash("token", token), { ...grant, expiresAt })
            return { token, expiresAt }
        } finally {
            this.#prepared.delete(key)
        }
    }

    async download(token: string, caller: ActionCaller): Promise<Buffer> {
        this.#check(caller)
        const key = this.#hash("token", token)
        const grant = this.#tickets.get(key)
        if (!grant || grant.session !== caller.session || grant.expiresAt <= Date.now()) unavailable()
        this.#tickets.delete(key)
        const page = await this.#inspect(grant.location, grant.input, caller)
        this.#check(caller)
        if ("options" in page) limitExceeded()
        if (grant.expiresAt <= Date.now() || grant.digest !== page.digest) unavailable()
        // The audit records permission to release the bytes, not a claim that the client received them.
        this.#audit("released", grant, page)
        return Buffer.from(page.text)
    }

    #check(caller: ActionCaller) {
        if (this.#closed) unavailable()
        caller.assertCurrent()
    }

    #expire() {
        const now = Date.now()
        for (const entries of [this.#prepared, this.#tickets]) {
            for (const [id, grant] of entries) if (grant.expiresAt <= now) entries.delete(id)
        }
    }

    #hash(domain: string, ...values: unknown[]) {
        return this.storage.fingerprint(JSON.stringify(["file.export", 1, domain, ...values]))
    }

    #operationKey(input: ExportRequest) {
        return this.#hash("intent", actor, input.idempotencyKey)
    }

    #confirmation(grant: Grant) {
        return this.#hash("confirmation", grant.session, grant.location, grant.input, grant.digest, grant.expiresAt)
    }

    async #inspect(location: ActionLocation, input: ExportRequest, caller: ActionCaller) {
        this.#check(caller)
        const { sourceId, sourceName, table, columns: allowed, rows, stamp, snapshot } = await this.readPage(location, input, caller)
        if (!rows.length) throw new ServiceError("invalid_input", "当前页没有可导出的数据。", "export_empty")
        if (rows.length > 200) limitExceeded()
        if (!allowed.length || allowed.length > 100 || new Set(allowed).size !== allowed.length) changed()
        const columns = input.columns ?? allowed
        if (!columns.length || new Set(columns).size !== columns.length || columns.some((field) => !allowed.includes(field))) {
            throw new ServiceError("invalid_input", "导出字段不在允许范围内，请重新选择。", "export_invalid_columns")
        }
        // Row indices alone are not identities. Recheck the entire ordered query page on all three reads.
        const selection = input.selection
        if (selection && (!snapshot || snapshot !== selection.snapshot || !selection.indices.length ||
            selection.indices.some((index, i) => !Number.isInteger(index) || index < 0 || index >= rows.length ||
                (i > 0 && index <= selection.indices[i - 1]!)))) changed()
        // Keep the full authorized projection in the recheck, even if the requested CSV omits a key column.
        const projection = rows.map((row) => allowed.map((column) => {
            if (!Object.hasOwn(row, column) || row[column] === undefined) changed()
            return row[column]
        }))
        const selected = selection ? selection.indices.map((index) => projection[index]!) : projection
        const positions = columns.map((name) => allowed.indexOf(name))
        const summary = { sourceId, sourceName, table, columns, rowCount: selected.length }
        const file = csv(columns, selected.map((row) => positions.map((index) => row[index]!)))
        if (!file) return { options: { ...summary, reason: "export_limit" } }
        return {
            summary: { ...summary, byteCount: file.byteCount },
            digest: this.#hash("page", sourceId, sourceName, table, stamp, allowed, projection, columns, selection),
            policy: this.#hash("policy", stamp),
            text: file.text,
        }
    }

    #audit(event: "prepared" | "issued" | "released", grant: Grant, page: {
        summary: Pick<ExportPreview, "sourceId" | "rowCount" | "byteCount">
        policy: string
    }) {
        const db = this.storage.db
        const key = this.#operationKey(grant.input)
        const { sourceId, rowCount, byteCount } = page.summary
        try {
            if (db.inTransaction) throw new Error("Export audit must commit before delivery")
            db.transaction(() => {
                const now = Date.now()
                if (event === "prepared") {
                    // Retain only a keyed intent digest beyond the audit window, including across restarts.
                    const inserted = db.prepare("INSERT INTO export_intents VALUES (?) ON CONFLICT DO NOTHING").run(key)
                    if (inserted.changes !== 1) changed()
                    db.prepare("DELETE FROM export_audit WHERE created_at <= ?").run(now - auditMs)
                }
                const result = db.prepare(`INSERT INTO export_audit (
                    operation_key, event, actor, created_at, source_id, workspace_id, revision, action_id, action_version,
                    policy_digest, target_digest, row_count, byte_count
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`).run(
                    key, event, actor, now, sourceId, grant.location.id, grant.input.revision, grant.location.actionId,
                    page.policy, grant.digest, rowCount, byteCount,
                )
                if (result.changes !== 1) throw new Error("Missing export audit")
            }).immediate()
        } catch (error) {
            if (error instanceof ServiceError) throw error
            throw new ServiceError("unavailable", "无法保存导出记录，请稍后重试。", "action_storage_unavailable")
        }
    }
}
