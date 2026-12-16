import type Database from "better-sqlite3"
import type { SecretCodec } from "./secrets.js"
import { expireReceipts, installReceiptLifecycle } from "./receipt-storage.js"
import { installWorkspaceHistory } from "./workspaces/history.js"
import { installTransformStorage } from "./workspaces/transform-store.js"
import { installWorkspaceReferences } from "./workspaces/references.js"

// Version zero includes both new instances and installations predating explicit versions.
function installBaseTables(db: Database.Database) {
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
}

function verifyInstanceKey(db: Database.Database, codec: SecretCodec) {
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
}

const currentVersion = 7

export function migrateStorage(db: Database.Database, codec: SecretCodec) {
    db.transaction(() => {
        const version = db.pragma("user_version", { simple: true }) as number
        if (version > currentVersion || version < 0) throw new Error("Unsupported Shuriva storage version")
        if (version < 1) installBaseTables(db)
        verifyInstanceKey(db, codec)
        if (version < 2) installWorkspaceReferences(db)
        if (version < 3) installReceiptLifecycle(db)
        if (version < 4) installWorkspaceHistory(db)
        if (version < 5) db.exec(`
            ALTER TABLE workspace_history ADD COLUMN active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1));
            CREATE UNIQUE INDEX workspace_history_revision ON workspace_history(workspace_id, revision);
        `)
        if (version < 6) installTransformStorage(db)
        if (version < 7) db.exec(`
            CREATE TABLE IF NOT EXISTS datasource_baselines (
                datasource_id TEXT PRIMARY KEY REFERENCES datasources(id) ON DELETE CASCADE,
                encrypted_payload TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS datasource_rule_history (
                datasource_id TEXT NOT NULL REFERENCES datasources(id) ON DELETE CASCADE,
                revision INTEGER NOT NULL, encrypted_payload TEXT NOT NULL,
                PRIMARY KEY (datasource_id, revision)
            );
        `)
        if (version < currentVersion) db.pragma(`user_version = ${currentVersion}`)
        expireReceipts(db)
    }).immediate()
}
