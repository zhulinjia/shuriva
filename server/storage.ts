import Database from "better-sqlite3"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { storagePaths } from "./storage-paths.js"
import { migrateStorage } from "./storage-migrations.js"
import { SecretCodec } from "./secrets.js"

class Storage {
    readonly db: Database.Database
    readonly dataDir: string
    readonly #secrets: SecretCodec

    constructor(db: Database.Database, dataDir: string, secrets: SecretCodec) {
        this.db = db
        this.dataDir = dataDir
        this.#secrets = secrets
    }

    open(value: string): unknown { return this.#secrets.open(value) }
    seal(value: unknown): string { return this.#secrets.seal(value) }
    fingerprint(value: string): string { return this.#secrets.fingerprint(value) }
    close(): void { this.db.close() }
}

export type { Storage }
export type ReadableStorage = Pick<Storage, "db" | "open">

export function openStorageReadOnly(directory: string): ReadableStorage & Pick<Storage, "close"> {
    const { dbPath, keyPath } = storagePaths(directory)
    const codec = new SecretCodec(readFileSync(keyPath))
    const db = new Database(dbPath, { readonly: true, fileMustExist: true })
    return { db, open: codec.open.bind(codec), close: db.close.bind(db) }
}

function initializeStorage({ dbPath, keyPath, snapshotsDir }: ReturnType<typeof storagePaths>) {
    const database = statSync(dbPath, { throwIfNoEntry: false })
    if (existsSync(keyPath)) {
        if (!database?.size) throw new Error("Instance database is missing or empty; refusing to open existing data")
        return false
    }
    if (database || [snapshotsDir, dbPath + "-wal", dbPath + "-shm", dbPath + "-journal"].some(existsSync)) {
        throw new Error("Master key is missing; refusing to open existing data")
    }
    writeFileSync(keyPath, randomBytes(32), { flag: "wx", mode: 0o600 })
    writeFileSync(dbPath, "", { flag: "wx", mode: 0o600 })
    return true
}

function checkExistingStorage(db: Database.Database, snapshotsDir: string) {
    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
    if (table.get("datasources")) return
    // Pre-versioned instances may lack a catalog. Creating one beside snapshots would orphan them all.
    if (existsSync(snapshotsDir) || !["admin", "workspaces", "settings", "create_receipts"].some(name => table.get(name))) {
        throw new Error("Instance database is incomplete; refusing to open existing data")
    }
}

export function createStorage(directory = process.env.SHURIVA_DATA_DIR || ".shuriva"): Storage {
    const paths = storagePaths(directory)
    const { dataDir, dbPath, keyPath, snapshotsDir } = paths
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    const fresh = initializeStorage(paths)
    const codec = new SecretCodec(readFileSync(keyPath))
    const db = new Database(dbPath, { fileMustExist: true })
    try {
        if (!fresh) checkExistingStorage(db, snapshotsDir)
        db.pragma("journal_mode = WAL")
        db.pragma("foreign_keys = ON")
        migrateStorage(db, codec)
    } catch (error) {
        db.close()
        throw error
    }
    return new Storage(db, dataDir, codec)
}
