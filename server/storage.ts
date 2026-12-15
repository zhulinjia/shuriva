import Database from "better-sqlite3"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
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

export function createStorage(directory = process.env.SHURIVA_DATA_DIR || ".shuriva"): Storage {
    const { dataDir, dbPath, keyPath } = storagePaths(directory)
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    if (!existsSync(keyPath)) {
        if (existsSync(dbPath)) throw new Error("Master key is missing; refusing to open existing data")
        try {
            writeFileSync(keyPath, randomBytes(32), { flag: "wx", mode: 0o600 })
        } catch (error) {
            // Another process may have initialized the same key concurrently.
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        }
    }
    const codec = new SecretCodec(readFileSync(keyPath))
    const db = new Database(dbPath)
    try {
        db.pragma("journal_mode = WAL")
        db.pragma("foreign_keys = ON")
        migrateStorage(db, codec)
    } catch (error) {
        db.close()
        throw error
    }
    return new Storage(db, dataDir, codec)
}
