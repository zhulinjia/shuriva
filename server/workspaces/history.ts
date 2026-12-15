import { isDeepStrictEqual } from "node:util"
import { WORKSPACE_HISTORY_LIMIT } from "../../shared/schemas/workspace-versions.js"
import type { HistoryAction, HistoryDirection } from "../../shared/schemas/workspace-requests.js"
import type { StoredWorkspace } from "../../shared/schemas/workspace-response.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"
import type { Storage } from "../storage.js"
import { historyEntrySchema } from "./schemas/history.js"

type HistoryRow = { direction: HistoryDirection; revision: number; payload: string }
export type VersionSnapshot = {
    revision: number
    document?: WorkspaceDocument
    updatedAt?: string
    replacedBy?: HistoryAction | "edit"
    restoredFrom?: number
}

export function installWorkspaceHistory(db: Storage["db"]) {
    db.exec(`
        CREATE TABLE workspace_history (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            direction TEXT NOT NULL CHECK(direction IN ('undo','redo')),
            revision INTEGER NOT NULL,
            payload TEXT NOT NULL,
            PRIMARY KEY(workspace_id, direction, revision)
        ) WITHOUT ROWID;
    `)
}

export type HistoryStep = { direction: HistoryAction; revision: number; document: WorkspaceDocument }

// Active rows form the undo/redo stacks. Recent inactive rows remain visible in the timeline.
export class WorkspaceHistory {
    constructor(private readonly storage: Pick<Storage, "db" | "seal" | "open">) {}

    withStatus(saved: StoredWorkspace): StoredWorkspace {
        const rows = this.storage.db.prepare<[string], { direction: HistoryDirection }>(
            "SELECT DISTINCT direction FROM workspace_history WHERE workspace_id = ? AND active = 1",
        ).all(saved.id)
        if (!rows.length) return saved
        const history = { undo: false, redo: false }
        for (const row of rows) history[row.direction] = true
        return { ...saved, history }
    }

    private decode(id: string, row: HistoryRow) {
        try {
            const entry = historyEntrySchema.parse(this.storage.open(row.payload))
            if (entry.workspaceId !== id || entry.direction !== row.direction || entry.revision !== row.revision) return
            return entry
        } catch {
            // One damaged or unsupported entry must not hide the rest of the history.
            return
        }
    }

    private recent(id: string) {
        return this.storage.db.prepare<[string, number], HistoryRow>(
            "SELECT direction, revision, payload FROM workspace_history WHERE workspace_id = ? ORDER BY revision DESC LIMIT ?",
        ).all(id, WORKSPACE_HISTORY_LIMIT)
    }

    snapshots(id: string): VersionSnapshot[] {
        return this.recent(id).map((row) => this.decode(id, row) ?? { revision: row.revision })
    }

    // Active undo/redo entries may outlive the visible timeline. Never collect
    // their private sources or assume a damaged snapshot has no references.
    visitRetained(id: string, visit: (document: WorkspaceDocument) => void) {
        const rows = this.storage.db.prepare<[string], HistoryRow>(
            "SELECT direction, revision, payload FROM workspace_history WHERE workspace_id = ?",
        ).iterate(id)
        for (const row of rows) {
            const entry = this.decode(id, row)
            if (!entry) return false
            visit(entry.document)
        }
        return true
    }

    select(id: string, revision: number): HistoryStep {
        // Component reads need only one encrypted payload, even for a workspace with many versions.
        const row = this.storage.db.prepare<[string, number, number], HistoryRow>(`
            SELECT direction, revision, payload FROM (
                SELECT direction, revision, payload FROM workspace_history
                WHERE workspace_id = ? ORDER BY revision DESC LIMIT ?
            ) WHERE revision = ?
        `).get(id, WORKSPACE_HISTORY_LIMIT, revision)
        const entry = row && this.decode(id, row)
        if (!entry) throw new ServiceError("conflict", "该版本已过期或无法读取，请刷新版本历史。", "workspace_history_unavailable")
        return { direction: "restore", revision, document: entry.document }
    }

    next(id: string, direction: HistoryDirection): HistoryStep {
        const row = this.storage.db.prepare<[string, HistoryDirection], HistoryRow>(
            "SELECT direction, revision, payload FROM workspace_history WHERE workspace_id = ? AND direction = ? AND active = 1 ORDER BY revision DESC LIMIT 1",
        ).get(id, direction)
        if (!row) throw new ServiceError("conflict", "没有可恢复的修改。", "workspace_history_empty")
        const entry = this.decode(id, row)
        if (!entry) throw new ServiceError("conflict", "无法恢复此版本，请检查工作台配置及所需扩展。", "workspace_history_unavailable")
        return entry
    }

    record(workspaceId: string, revision: number, before: WorkspaceDocument, after: WorkspaceDocument, step?: HistoryStep, updatedAt?: string) {
        const { db } = this.storage
        if (!db.inTransaction) throw new Error("Workspace history requires a write transaction")
        const moving = step && step.direction !== "restore"
        if (moving) {
            const removed = db.prepare(
                "UPDATE workspace_history SET active = 0 WHERE workspace_id = ? AND direction = ? AND revision = ? AND active = 1",
            ).run(workspaceId, step.direction, step.revision)
            if (!removed.changes) throw new ServiceError("conflict", "工作台已更新，请读取当前版本。", "workspace_revision_conflict")
        } else {
            if (isDeepStrictEqual(before, after)) return
            db.prepare("UPDATE workspace_history SET active = 0 WHERE workspace_id = ? AND direction = 'redo' AND active = 1").run(workspaceId)
        }
        const direction = step?.direction === "undo" ? "redo" : "undo"
        const payload = this.storage.seal({
            workspaceId, direction, revision, document: before, updatedAt,
            replacedBy: step?.direction ?? "edit",
            restoredFrom: step?.direction === "restore" ? step.revision : undefined,
        })
        db.prepare("INSERT INTO workspace_history(workspace_id, direction, revision, payload) VALUES (?, ?, ?, ?)")
            .run(workspaceId, direction, revision, payload)
        if (!moving) {
            db.prepare(`DELETE FROM workspace_history WHERE workspace_id = ? AND direction = 'undo' AND active = 1 AND revision IN (
                SELECT revision FROM workspace_history WHERE workspace_id = ? AND direction = 'undo' AND active = 1
                ORDER BY revision DESC LIMIT -1 OFFSET ?
            )`).run(workspaceId, workspaceId, WORKSPACE_HISTORY_LIMIT)
        }
        // Keep the newest versions independently of stack moves. Older rows survive only while needed by undo/redo.
        db.prepare(`DELETE FROM workspace_history WHERE workspace_id = ? AND active = 0 AND revision NOT IN (
            SELECT revision FROM workspace_history WHERE workspace_id = ? ORDER BY revision DESC LIMIT ?
        )`).run(workspaceId, workspaceId, WORKSPACE_HISTORY_LIMIT)
    }
}
