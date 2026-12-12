import type Database from "better-sqlite3"
import type { WorkspaceSummary } from "../../shared/schemas/workspace-summary.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { storedWorkspaceDocumentSchema } from "./schemas/stored-document.js"

export class WorkspaceCatalog {
    readonly #db: Database.Database
    readonly #write
    readonly #missing

    constructor(db: Database.Database) {
        this.#db = db
        this.#write = db.prepare("INSERT OR REPLACE INTO workspace_summaries(id, summary) VALUES (?, ?)")
        this.#missing = db.prepare<[], { id: string; document: string }>(
            "SELECT w.id, w.document FROM workspaces w LEFT JOIN workspace_summaries s USING(id) WHERE s.id IS NULL LIMIT 32",
        )
    }

    record(id: string, document?: WorkspaceDocument) {
        this.#write.run(id, JSON.stringify({
            title: document?.title ?? "无法读取的工作台",
            description: document?.description ?? "",
            datasourceIds: document ? [...new Set(document.queries.map((query) => query.datasourceId))] : [],
            componentCount: document?.components.length ?? 0,
            unavailable: !document,
        }))
    }

    list() {
        const hasMissing = this.#db.prepare("SELECT 1 FROM workspaces w LEFT JOIN workspace_summaries s USING(id) WHERE s.id IS NULL LIMIT 1").get()
        if (hasMissing) this.#db.transaction(() => this.hydrate()).immediate()
        return this.#db.prepare<[], { id: string; revision: number; updatedAt: string; summary: string }>(
            `SELECT w.id, w.revision, w.updated_at AS updatedAt, s.summary FROM workspaces w
             JOIN workspace_summaries s USING(id) ORDER BY w.updated_at DESC, w.id`,
        ).all().map(({ summary, ...entry }): WorkspaceSummary => ({ ...entry, ...JSON.parse(summary) }))
    }

    // Backfill restored documents in batches while holding the catalog write lock.
    private hydrate() {
        for (let batch = this.#missing.all(); batch.length; batch = this.#missing.all()) {
            for (const row of batch) {
                let document: WorkspaceDocument | undefined
                try { document = storedWorkspaceDocumentSchema.parse(JSON.parse(row.document)) }
                catch { /* Retain the original record and mark only its listing unavailable. */ }
                this.record(row.id, document)
            }
        }
    }
}
