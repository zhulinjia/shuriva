import type Database from "better-sqlite3"
import { ServiceError } from "./errors.js"
import type { Storage } from "./storage.js"

export type CreateOperation = {
    replay<T>(): T | undefined
    complete<T>(result: T): T
}

type Receipt = { fingerprint: string; response: string }
type OperationIdentity = { kind: string; key: string; fingerprint: string }

function prepareReceipts(db: Database.Database) {
    return {
        read: db.prepare<[string, string], Receipt>("SELECT fingerprint, response FROM create_receipts WHERE kind = ? AND operation_key = ?"),
        insert: db.prepare<[string, string, string, string]>("INSERT INTO create_receipts(kind, operation_key, fingerprint, response) VALUES (?, ?, ?, ?)"),
    }
}

export class CreateOperations {
    readonly #storage: Pick<Storage, "db" | "fingerprint">
    readonly #receipts: ReturnType<typeof prepareReceipts>

    constructor(storage: Pick<Storage, "db" | "fingerprint">) {
        this.#storage = storage
        this.#receipts = prepareReceipts(storage.db)
    }

    begin(kind: string, key: string, input: unknown): CreateOperation {
        const fingerprint = this.#storage.fingerprint(JSON.stringify(input))
        return new StoredCreateOperation(this.#receipts, { kind, key, fingerprint })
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
        return JSON.parse(receipt.response) as T
    }

    complete<T>(result: T): T {
        // The receipt and the created resource must commit or roll back together.
        if (!this.#receipts.insert.database.inTransaction) throw new Error("Create receipt requires a write transaction")
        const { kind, key, fingerprint } = this.#identity
        this.#receipts.insert.run(kind, key, fingerprint, JSON.stringify(result))
        return result
    }
}
