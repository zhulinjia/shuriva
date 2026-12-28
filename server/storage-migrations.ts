import type Database from "better-sqlite3"
import type { SecretCodec } from "./secrets.js"
import { storageVersion as currentVersion, storageKeyMarker as markerKey } from "./storage-format.js"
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
        if (version < 8) db.exec(`
            CREATE TABLE IF NOT EXISTS api_dispatch (
                id TEXT PRIMARY KEY,
                workspace_id TEXT NOT NULL, workspace_revision INTEGER NOT NULL, action_id TEXT NOT NULL,
                datasource_id TEXT NOT NULL, operation_id TEXT NOT NULL, encrypted_name TEXT NOT NULL,
                ticket_hash TEXT NOT NULL UNIQUE, session_hash TEXT NOT NULL, input_hash TEXT NOT NULL,
                approval_hash TEXT NOT NULL, target_hash TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('prepared','dispatching','unknown','accepted','succeeded','failed')),
                created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, verified_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS api_dispatch_history ON api_dispatch(workspace_id, created_at DESC);
            CREATE INDEX IF NOT EXISTS api_dispatch_expiry ON api_dispatch(expires_at) WHERE state='prepared';
            CREATE UNIQUE INDEX IF NOT EXISTS api_dispatch_operation ON api_dispatch(datasource_id, operation_id)
                WHERE state IN ('dispatching','unknown','accepted');
            CREATE UNIQUE INDEX IF NOT EXISTS api_dispatch_target ON api_dispatch(target_hash)
                WHERE state IN ('dispatching','unknown','accepted');
        `)
        if (version < 9) {
            // Only the ledger creates this table. Leave missing process identities unknown.
            const columns = db.prepare<[], { name: string }>("PRAGMA table_info(database_executors)").all()
            if (columns.length && !columns.some(column => column.name === "instance")) {
                db.exec("ALTER TABLE database_executors ADD COLUMN instance TEXT")
            }
            // Document validation changed. Rebuild derived data from the originals on first use.
            db.exec(`
                DELETE FROM workspace_summaries;
                INSERT OR IGNORE INTO pending_workspace_references(workspace_id) SELECT id FROM workspaces;
            `)
        }
        if (version < 10) db.exec(`
            CREATE TABLE IF NOT EXISTS workspace_organization (
                id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
                organization_revision INTEGER NOT NULL CHECK (organization_revision > 0),
                favorite INTEGER NOT NULL CHECK (favorite IN (0,1)),
                group_name TEXT,
                trashed_at TEXT
            );
        `)
        if (version < 11) db.exec(`
            CREATE INDEX IF NOT EXISTS audit_by_date ON audit(created_at);
            CREATE TABLE IF NOT EXISTS ai_daily_usage (
                day TEXT PRIMARY KEY, requests INTEGER NOT NULL DEFAULT 0,
                tokens INTEGER NOT NULL DEFAULT 0, reserved INTEGER NOT NULL DEFAULT 0,
                denied INTEGER NOT NULL DEFAULT 0
            );
        `)
        if (version < 12) db.exec(`
            CREATE TABLE IF NOT EXISTS assistant_dialogue_snapshots (
                branch TEXT PRIMARY KEY,
                session_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
                encrypted_payload TEXT NOT NULL,
                bytes INTEGER NOT NULL CHECK (bytes > 0 AND bytes <= 33554432)
            );
            CREATE INDEX IF NOT EXISTS dialogue_session ON assistant_dialogue_snapshots(session_hash);
        `)
        if (version < 13) db.exec(`
            CREATE TABLE IF NOT EXISTS workspace_assistant_memory (
                workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
                revision INTEGER NOT NULL CHECK(revision > 0),
                encrypted_payload TEXT NOT NULL
            );
        `)
        if (version < currentVersion) db.pragma(`user_version = ${currentVersion}`)
        expireReceipts(db)
    }).immediate()
}
