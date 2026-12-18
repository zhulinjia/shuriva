import type Database from "better-sqlite3"

// Keys are session-bound digests. Neither the browser's draft ID nor a session identifier enters a report.
export function createDraftIndex(db: Database.Database) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS draft_entries (
            entry TEXT PRIMARY KEY, draft TEXT NOT NULL, started INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS draft_owner ON draft_entries(draft);
        CREATE TABLE IF NOT EXISTS draft_claims (
            draft TEXT PRIMARY KEY, workspace TEXT NOT NULL UNIQUE, claimed INTEGER NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS drop_trace_link AFTER DELETE ON traces
        BEGIN DELETE FROM draft_entries WHERE entry = OLD.trace; END;
        CREATE TRIGGER IF NOT EXISTS drop_event_link AFTER DELETE ON log_events
        BEGIN DELETE FROM draft_entries WHERE entry = OLD.id; END;
    `)
}

export function expireDraftIndex(db: Database.Database, cutoff: number) {
    db.prepare("DELETE FROM draft_entries WHERE started <= ?").run(cutoff)
    db.prepare("DELETE FROM draft_claims WHERE claimed <= ?").run(cutoff)
}

export function trackDraft(db: Database.Database, draft: string, id: string, started: number) {
    // A preview already in flight at the first save may finish after it.
    const claim = db.prepare<[string], { workspace: string; claimed: number }>(
        "SELECT workspace, claimed FROM draft_claims WHERE draft = ?",
    ).get(draft)
    if (claim) return started <= claim.claimed ? claim.workspace : undefined
    db.prepare("INSERT INTO draft_entries(entry, draft, started) VALUES (?, ?, ?)").run(id, draft, started)
}

// Run in the same transaction as the create event. Saved rows can never be moved to another workspace.
export function claimDraft(db: Database.Database, draft: string, workspace: string, now: number) {
    const result = db.prepare("INSERT OR IGNORE INTO draft_claims(draft, workspace, claimed) VALUES (?, ?, ?)")
        .run(draft, workspace, now)
    if (!result.changes) return
    db.prepare(`UPDATE traces SET summary = json_set(summary, '$.workspaceId', ?),
        report = json_set(report, '$.workspaceId', ?)
        WHERE trace IN (SELECT entry FROM draft_entries WHERE draft = ?)
        AND json_extract(summary, '$.workspaceId') IS NULL`).run(workspace, workspace, draft)
    db.prepare(`UPDATE log_events SET workspace = ?, report = json_set(report, '$.workspaceId', ?)
        WHERE id IN (SELECT entry FROM draft_entries WHERE draft = ?) AND workspace IS NULL`).run(workspace, workspace, draft)
    db.prepare("DELETE FROM draft_entries WHERE draft = ?").run(draft)
}
