import { randomUUID } from "node:crypto"
import { WorkspaceCatalog } from "./catalog.js"
import { storedWorkspaceDocumentSchema } from "./schemas/stored-document.js"
import type { StoredWorkspace } from "../../shared/schemas/workspace-response.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"
import type Database from "better-sqlite3"

type WorkspaceRow = Omit<StoredWorkspace, "document"> & { document: string }

function decodeWorkspace(row: WorkspaceRow): StoredWorkspace {
    try { return { ...row, document: storedWorkspaceDocumentSchema.parse(JSON.parse(row.document)) } }
    catch { throw new ServiceError("conflict", "无法读取此工作台的文档版本或结构。", "workspace_document_unavailable") }
}

export class WorkspaceStore {
    readonly #db: Database.Database
    readonly #catalog: WorkspaceCatalog

    constructor(db: Database.Database) {
        this.#db = db
        this.#catalog = new WorkspaceCatalog(db)
    }

    summaries() { return this.#catalog.list() }

    /** A malformed saved document must prevent datasource deletion. */
    usesDatasource(datasourceId: string): boolean {
        const rows = this.#db.prepare<[], { document: string }>("SELECT document FROM workspaces").iterate()
        for (const row of rows) {
            const document = storedWorkspaceDocumentSchema.parse(JSON.parse(row.document))
            if (document.queries.some((query) => query.datasourceId === datasourceId)) return true
        }
        return false
    }

    lookupAliases(datasourceId: string) {
        return this.#db.prepare<[string], { tableName: string; alias: string }>(
            `SELECT q.value ->> '$.table' AS tableName, f.value ->> '$.as' AS alias
             FROM workspaces AS w, json_each(w.document, '$.queries') AS q, json_each(q.value, '$.lookup.fields') AS f
             WHERE q.value ->> '$.datasourceId' = ?`,
        ).all(datasourceId)
    }

    list(): StoredWorkspace[] {
        const rows = this.#db.prepare<[], WorkspaceRow>(
            "SELECT id, document, revision, updated_at AS updatedAt FROM workspaces ORDER BY updated_at DESC",
        ).all()
        return rows.flatMap((row) => {
            try { return [decodeWorkspace(row)] }
            catch (error) {
                if (error instanceof ServiceError && error.reason === "workspace_document_unavailable") return []
                throw error
            }
        })
    }

    get(id: string): StoredWorkspace | null {
        const row = this.#db.prepare<[string], WorkspaceRow>(
            "SELECT id, document, revision, updated_at AS updatedAt FROM workspaces WHERE id = ?",
        ).get(id)
        return row ? decodeWorkspace(row) : null
    }

    requireWorkspace(id: string): StoredWorkspace {
        const workspace = this.get(id)
        if (!workspace) throw new ServiceError("not_found", "Workspace not found")
        return workspace
    }

    revision(id: string): number | undefined {
        return this.#db.prepare<[string], { revision: number }>("SELECT revision FROM workspaces WHERE id = ?").get(id)?.revision
    }

    create(document: WorkspaceDocument): StoredWorkspace {
        const id = randomUUID()
        const updatedAt = new Date().toISOString()
        this.#db.prepare("INSERT INTO workspaces(id, document, revision, updated_at) VALUES (?, ?, 1, ?)")
            .run(id, JSON.stringify(document), updatedAt)
        this.#catalog.record(id, document)
        return { id, document, revision: 1, updatedAt }
    }

    update(id: string, revision: number, document: WorkspaceDocument): StoredWorkspace {
        const updatedAt = new Date().toISOString()
        const result = this.#db.prepare(
            "UPDATE workspaces SET document = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?",
        ).run(JSON.stringify(document), updatedAt, id, revision)
        if (!result.changes) throw new ServiceError("conflict", "Workspace changed or no longer exists")
        this.#catalog.record(id, document)
        return { id, document, revision: revision + 1, updatedAt }
    }

    remove(id: string, revision: number): void {
        const result = this.#db.prepare("DELETE FROM workspaces WHERE id = ? AND revision = ?").run(id, revision)
        if (!result.changes) {
            if (this.#db.prepare("SELECT 1 FROM workspaces WHERE id = ?").get(id))
                throw new ServiceError("conflict", "工作台版本已更新，未删除。", "workspace_revision_conflict")
            throw new ServiceError("not_found", "Workspace not found")
        }
    }

    write<T>(operation: () => T): T {
        return this.#db.transaction(operation).immediate()
    }
}
