import { randomUUID } from "node:crypto"
import type { Storage } from "../storage.js"
import { WorkspaceHistory, type HistoryStep } from "./history.js"
import { WorkspaceCatalog } from "./catalog.js"
import { WorkspaceReferenceIndex } from "./references.js"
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
    readonly #references: WorkspaceReferenceIndex

    readonly history: WorkspaceHistory

    constructor(storage: Pick<Storage, "db" | "open" | "seal">) {
        const { db } = storage
        this.history = new WorkspaceHistory(storage)
        this.#db = db
        this.#catalog = new WorkspaceCatalog(db)
        this.#references = new WorkspaceReferenceIndex(db)
    }

    summaries() { return this.#catalog.list() }

    usesDatasource(datasourceId: string): boolean {
        return this.#references.usesDatasource(datasourceId)
    }

    lookupAliases(datasourceId: string) {
        return this.#references.lookupAliases(datasourceId)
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
        if (!workspace) throw new ServiceError("not_found", "工作台不存在或已删除。", "workspace_deleted")
        return workspace
    }

    revision(id: string): number | undefined {
        return this.#db.prepare<[string], { revision: number }>("SELECT revision FROM workspaces WHERE id = ?").get(id)?.revision
    }

    create(document: WorkspaceDocument, initialDocument?: WorkspaceDocument): StoredWorkspace {
        const id = randomUUID()
        const updatedAt = new Date().toISOString()
        return this.write(() => {
            this.#db.prepare("INSERT INTO workspaces(id, document, revision, updated_at) VALUES (?, ?, 1, ?)")
                .run(id, JSON.stringify(document), updatedAt)
            this.#catalog.record(id, document)
            this.#references.record(id, document)
            if (initialDocument) this.history.record(id, 0, initialDocument, document)
            return this.history.withStatus({ id, document, revision: 1, updatedAt })
        })
    }

    update(id: string, revision: number, document: WorkspaceDocument, step?: HistoryStep): StoredWorkspace {
        const updatedAt = new Date().toISOString()
        return this.write(() => {
            const previous = this.requireWorkspace(id)
            const result = this.#db.prepare(
                "UPDATE workspaces SET document = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?",
            ).run(JSON.stringify(document), updatedAt, id, revision)
            if (!result.changes) this.throwWriteConflict(id)
            this.#catalog.record(id, document)
            this.#references.record(id, document)
            this.history.record(id, revision, previous.document, document, step, previous.updatedAt)
            return this.history.withStatus({ id, document, revision: revision + 1, updatedAt })
        })
    }

    remove(id: string, revision: number): void {
        const result = this.#db.prepare("DELETE FROM workspaces WHERE id = ? AND revision = ?").run(id, revision)
        if (!result.changes) this.throwWriteConflict(id)
    }

    private throwWriteConflict(id: string): never {
        if (this.revision(id) === undefined) throw new ServiceError("not_found", "工作台不存在或已删除。", "workspace_deleted")
        throw new ServiceError("conflict", "工作台版本已更新，操作未生效。", "workspace_revision_conflict")
    }

    write<T>(operation: () => T): T {
        return this.#db.transaction(operation).immediate()
    }
}
