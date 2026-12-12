import Database from "better-sqlite3"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { storagePaths } from "./storage-paths.js"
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
        db.transaction(() => {
            db.exec(`
      CREATE TABLE IF NOT EXISTS admin (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        username TEXT NOT NULL,
        password_hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS datasources (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        engine TEXT NOT NULL,
        encrypted_config TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS datasource_metadata (
        datasource_id TEXT PRIMARY KEY REFERENCES datasources(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        encrypted_payload TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        document TEXT NOT NULL,
        revision INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspace_summaries (
        id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE, summary TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS invalidate_workspace_summary AFTER UPDATE OF document ON workspaces
      BEGIN DELETE FROM workspace_summaries WHERE id = NEW.id; END;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS file_source_cleanup (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS create_receipts (
        kind TEXT NOT NULL, operation_key TEXT NOT NULL, fingerprint TEXT NOT NULL, response TEXT NOT NULL,
        PRIMARY KEY(kind, operation_key)
      );
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY,
        action TEXT NOT NULL,
        target TEXT,
        created_at TEXT NOT NULL
      );
    `)
            const markerKey = "storage-key-check-v1"
            const marker = db.prepare<[string], { value: string }>("SELECT value FROM settings WHERE key = ?").get(markerKey)
            if (marker) {
                if (codec.open(marker.value) !== markerKey) throw new Error("Master key does not match this instance")
            } else {
                // Older instances have no verifier. Check all existing encrypted records before enabling writes.
                const encrypted = db.prepare<[], { value: string }>(`
                    SELECT encrypted_config AS value FROM datasources
                    UNION ALL SELECT encrypted_payload FROM datasource_metadata
                    UNION ALL SELECT value FROM settings WHERE key = 'ai'
                `)
                for (const row of encrypted.iterate()) codec.open(row.value)
                db.prepare("INSERT INTO settings(key, value) VALUES (?, ?)").run(markerKey, codec.seal(markerKey))
            }
        }).immediate()
    } catch (error) {
        db.close()
        throw error
    }
    return new Storage(db, dataDir, codec)
}
