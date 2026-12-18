import type Database from "better-sqlite3"
import { workspaceSourceIds } from "../../shared/workspace-sources.js"
import type { WorkspaceManage, WorkspaceSummary } from "../../shared/schemas/workspace-summary.js"
import { ServiceError } from "../errors.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { storedWorkspaceDocumentSchema } from "../../shared/schemas/workspace-response.js"

type Organization = {
    revision: number
    organizationRevision: number
    favorite: number
    groupName: string | null
    trashedAt: string | null
}
type Listing = Organization & { id: string; updatedAt: string; summary: string }
const fields = `w.revision, COALESCE(o.organization_revision, 0) AS organizationRevision,
    COALESCE(o.favorite, 0) AS favorite, o.group_name AS groupName, o.trashed_at AS trashedAt`
const entries = "workspaces w LEFT JOIN workspace_organization o USING(id)"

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
            datasourceIds: document ? workspaceSourceIds(document) : [],
            componentCount: (document?.components.length ?? 0) + (document ? document.apiActions?.length ?? 0 : 0),
            unavailable: !document,
        }))
    }

    list(trash = false) {
        const hasMissing = this.#db.prepare("SELECT 1 FROM workspaces w LEFT JOIN workspace_summaries s USING(id) WHERE s.id IS NULL LIMIT 1").get()
        if (hasMissing) this.#db.transaction(() => this.hydrate()).immediate()
        const filter = trash ? "o.trashed_at IS NOT NULL ORDER BY o.trashed_at" : "o.trashed_at IS NULL ORDER BY w.updated_at"
        return this.#db.prepare<[], Listing>(
            `SELECT w.id, w.updated_at AS updatedAt, s.summary, ${fields} FROM ${entries}
             JOIN workspace_summaries s USING(id) WHERE ${filter} DESC, w.id`,
        ).all().map(({ summary, favorite, groupName, trashedAt, ...entry }): WorkspaceSummary => ({
            ...JSON.parse(summary), ...entry, favorite: Boolean(favorite),
            ...(groupName && { group: groupName }), ...(trashedAt && { trashedAt }),
        }))
    }

    manage(id: string, input: WorkspaceManage) {
        if (!this.#db.inTransaction) throw new Error("Workspace management requires a write transaction")
        const state = this.#db.prepare<[string], Organization>(`SELECT ${fields} FROM ${entries} WHERE w.id=?`).get(id)
        if (!state) throw new ServiceError("not_found", "工作台不存在或已删除。", "workspace_deleted")
        if (state.revision !== input.revision || state.organizationRevision !== input.organizationRevision ||
            Boolean(state.trashedAt) !== (input.action === "restore")) {
            throw new ServiceError("conflict", "工作台已变化，请刷新目录后重试。", "workspace_revision_conflict")
        }
        const favorite = input.action === "favorite" ? Number(input.favorite) : state.favorite
        const group = input.action === "group" ? input.group || null : state.groupName
        const trashedAt = input.action === "trash" ? new Date().toISOString() : null
        if (favorite === state.favorite && group === state.groupName && trashedAt === state.trashedAt) return
        this.#db.prepare(`
            INSERT INTO workspace_organization(id, organization_revision, favorite, group_name, trashed_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET organization_revision=excluded.organization_revision,
                favorite=excluded.favorite, group_name=excluded.group_name, trashed_at=excluded.trashed_at
        `).run(id, state.organizationRevision + 1, favorite, group, trashedAt)
        if (trashedAt !== state.trashedAt) {
            this.#db.prepare("UPDATE workspaces SET revision=revision+1 WHERE id=?").run(id)
            // A delayed create request must not reopen a recycled workspace.
            if (trashedAt) this.#db.prepare(`
                UPDATE create_receipts SET state='removed', response='', resource_id=NULL, expires_at=NULL
                WHERE state='active' AND kind='workspace' AND resource_id=?
            `).run(id)
        }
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
