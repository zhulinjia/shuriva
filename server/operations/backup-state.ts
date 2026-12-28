import Database from "better-sqlite3"
import { uuidSchema } from "../../shared/schemas/identifiers.js"
import { SecretCodec } from "../secrets.js"
import { storageKeyMarker, storageVersion } from "../storage-format.js"
import { assertClosed, invalid } from "./backup-files.js"

// Only staged copies are opened by SQLite. No database attachment, migration, connection or script execution.
function inspect<T>(path: string, run: (db: Database.Database, version: number) => T) {
    assertClosed(path)
    const db = new Database(path, { fileMustExist: true, timeout: 0 })
    try {
        db.pragma("trusted_schema = OFF")
        db.pragma("query_only = ON")
        if (db.pragma("integrity_check", { simple: true }) !== "ok" ||
            db.prepare("SELECT 1 FROM pragma_foreign_key_check LIMIT 1").get()) invalid()
        return run(db, db.pragma("user_version", { simple: true }) as number)
    } finally {
        db.close()
        assertClosed(path)
    }
}

export function inspectInstance(path: string, key: Buffer) {
    return inspect(path, (db, version) => {
        if (version !== storageVersion) invalid()
        const secrets = new SecretCodec(key)
        const marker = db.prepare<[string], { value: string }>("SELECT value FROM settings WHERE key=?").get(storageKeyMarker)
        if (!marker || secrets.open(marker.value) !== storageKeyMarker) invalid()
        // Verify ciphertext without following any external database path or API endpoint.
        const encrypted = db.prepare<[], { value: string }>(`
            SELECT encrypted_config AS value FROM datasources
            UNION ALL SELECT encrypted_payload FROM datasource_metadata
            UNION ALL SELECT encrypted_payload FROM datasource_baselines
            UNION ALL SELECT encrypted_payload FROM datasource_rule_history
            UNION ALL SELECT encrypted_payload FROM assistant_dialogue_snapshots
            UNION ALL SELECT encrypted_payload FROM workspace_assistant_memory
            UNION ALL SELECT payload FROM workspace_history
            UNION ALL SELECT payload FROM workspace_transform_sources
            UNION ALL SELECT value FROM settings WHERE key='ai' OR key GLOB 'source-dictionary:*'
        `)
        for (const row of encrypted.iterate()) secrets.open(row.value)
        const files = db.prepare<[], { id: string; encrypted_config: string }>(
            "SELECT id, encrypted_config FROM datasources WHERE engine='file' ORDER BY id",
        )
        return files.all().map(({ id, encrypted_config }) => {
            const config = secrets.open(encrypted_config)
            if (JSON.stringify(config) !== "{}") invalid()
            return uuidSchema.parse(id)
        })
    })
}

export function inspectSnapshot(path: string) {
    return inspect(path, (db, revision) => {
        if (revision < 1 || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get()) invalid()
        return revision
    })
}

export function revokeRestoredSessions(path: string) {
    assertClosed(path)
    const db = new Database(path, { fileMustExist: true, timeout: 0 })
    try {
        db.pragma("trusted_schema = OFF")
        if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name COLLATE NOCASE IN ('sessions','assistant_dialogue_snapshots')").get()) invalid()
        db.pragma("synchronous = FULL")
        db.transaction(() => {
            db.prepare("DELETE FROM assistant_dialogue_snapshots").run()
            db.prepare("DELETE FROM sessions").run()
        }).immediate()
        db.pragma("wal_checkpoint(TRUNCATE)")
    } finally { db.close() }
    inspect(path, checked => {
        if (checked.prepare("SELECT 1 FROM sessions UNION ALL SELECT 1 FROM assistant_dialogue_snapshots LIMIT 1").get()) invalid()
    })
}
