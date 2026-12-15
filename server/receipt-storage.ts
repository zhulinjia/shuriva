import type Database from "better-sqlite3"

// Keep a compact identity after replay expires. A delayed retry must never create a duplicate.
export const replaySeconds = 7 * 24 * 60 * 60

export function installReceiptLifecycle(db: Database.Database) {
    db.exec(`
        ALTER TABLE create_receipts ADD COLUMN resource_id TEXT;
        ALTER TABLE create_receipts ADD COLUMN expires_at INTEGER;
        ALTER TABLE create_receipts ADD COLUMN state TEXT NOT NULL DEFAULT 'active'
            CHECK (state IN ('active', 'removed', 'expired'));

        UPDATE create_receipts SET
            resource_id = CASE WHEN json_valid(response) THEN json_extract(response, '$.id') END,
            expires_at = unixepoch() + ${replaySeconds};
        UPDATE create_receipts SET state = 'removed', response = '', resource_id = NULL, expires_at = NULL
        WHERE resource_id IS NULL
           OR (kind = 'workspace' AND NOT EXISTS (SELECT 1 FROM workspaces WHERE id = resource_id))
           OR (kind IN ('file','datasource') AND NOT EXISTS (SELECT 1 FROM datasources WHERE id = resource_id));
        UPDATE create_receipts SET response = json_remove(response, '$.document')
        WHERE state = 'active' AND kind = 'workspace';

        CREATE INDEX receipt_resource ON create_receipts(resource_id, kind) WHERE state = 'active';
        CREATE INDEX receipt_expiry ON create_receipts(expires_at) WHERE state = 'active';

        CREATE TRIGGER retire_workspace_receipts AFTER DELETE ON workspaces BEGIN
            UPDATE create_receipts SET state = 'removed', response = '', resource_id = NULL, expires_at = NULL
            WHERE state = 'active' AND resource_id = OLD.id AND kind = 'workspace';
        END;
        CREATE TRIGGER retire_datasource_receipts AFTER DELETE ON datasources BEGIN
            UPDATE create_receipts SET state = 'removed', response = '', resource_id = NULL, expires_at = NULL
            WHERE state = 'active' AND resource_id = OLD.id AND kind IN ('datasource','file');
        END;
    `)
}

// Startup and successful creates perform cleanup. Reads independently check the deadline.
export function expireReceipts(db: Database.Database) {
    db.prepare(`UPDATE create_receipts SET state = 'expired', response = '', resource_id = NULL, expires_at = NULL
        WHERE state = 'active' AND expires_at <= unixepoch()`).run()
}
