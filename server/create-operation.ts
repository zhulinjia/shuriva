import type Database from "better-sqlite3"
import { ServiceError } from "./errors.js"
import { expireReceipts, replaySeconds } from "./receipt-storage.js"
import type { Storage } from "./storage.js"

export type CreateOperation = {
    replay<T>(): T | undefined
    complete<T extends { id: string }>(result: T): T
}

type Receipt = { fingerprint: string; response: string; state: "active" | "removed" | "expired" }
type ReloadWorkspace = (id: string, revision: number) => unknown
type OperationIdentity = { kind: string; key: string; fingerprint: string; document?: unknown; reload?: ReloadWorkspace }

function prepareReceipts(db: Database.Database) {
    return {
        read: db.prepare<[string, string], Receipt>(`
            SELECT fingerprint, response, CASE WHEN expires_at <= unixepoch() THEN 'expired' ELSE state END AS state
            FROM create_receipts WHERE kind = ? AND operation_key = ?`),
        insert: db.prepare<[string, string, string, string, string]>(`
            INSERT INTO create_receipts(kind, operation_key, fingerprint, resource_id, response, expires_at)
            VALUES (?, ?, ?, ?, ?, unixepoch() + ${replaySeconds})`),
    }
}

function workspaceDocument(input: unknown) {
    return input && typeof input === "object" && "document" in input ? input.document : input
}

export class CreateOperations {
    readonly #storage: Pick<Storage, "db" | "fingerprint">
    readonly #receipts: ReturnType<typeof prepareReceipts>

    constructor(storage: Pick<Storage, "db" | "fingerprint">) {
        this.#storage = storage
        this.#receipts = prepareReceipts(storage.db)
    }

    begin(kind: string, key: string, input: unknown, reload?: ReloadWorkspace): CreateOperation {
        const fingerprint = this.#storage.fingerprint(JSON.stringify(input))
        // The fingerprint includes the preview, while replay returns only the committed document.
        const document = kind === "workspace" && !reload ? workspaceDocument(input) : undefined
        return new StoredCreateOperation(this.#receipts, { kind, key, fingerprint, document, reload })
    }
}

class StoredCreateOperation implements CreateOperation {
    readonly #receipts: ReturnType<typeof prepareReceipts>
    readonly #identity: OperationIdentity

    constructor(receipts: ReturnType<typeof prepareReceipts>, identity: OperationIdentity) {
        this.#receipts = receipts
        this.#identity = identity
    }

    replay<T>(): T | undefined {
        const { kind, key, fingerprint } = this.#identity
        const receipt = this.#receipts.read.get(kind, key)
        if (!receipt) return
        if (receipt.fingerprint !== fingerprint) {
            throw new ServiceError("conflict", "此操作标识已用于不同的创建请求。", "idempotency_conflict")
        }
        if (receipt.state === "removed") {
            throw new ServiceError("conflict", "原操作创建的资源已删除。请重新发起创建。", "creation_removed")
        }
        if (receipt.state === "expired") {
            throw new ServiceError("conflict", "创建回执已过期，请先查看列表确认创建结果。", "receipt_expired")
        }
        const result = JSON.parse(receipt.response)
        // Server-assigned private bindings must come from the authorized, committed revision.
        if (kind === "workspace" && this.#identity.reload) return this.#identity.reload(result.id, result.revision) as T
        // The fingerprint matches the validated request. No second copy of the document is stored.
        if (kind === "workspace" && "revision" in result) result.document = this.#identity.document
        return result as T
    }

    complete<T extends { id: string }>(result: T): T {
        // The receipt and the created resource must commit or roll back together.
        if (!this.#receipts.insert.database.inTransaction) throw new Error("Create receipt requires a write transaction")
        const { kind, key, fingerprint } = this.#identity
        expireReceipts(this.#receipts.insert.database)
        const response = kind === "workspace" ? { ...result, document: undefined } : result
        this.#receipts.insert.run(kind, key, fingerprint, result.id, JSON.stringify(response))
        return result
    }
}
