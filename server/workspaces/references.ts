import type Database from "better-sqlite3"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"
import { storedWorkspaceDocumentSchema } from "../../shared/schemas/workspace-response.js"

/** Called inside the storage migration transaction, including for pre-index backups. */
export function installWorkspaceReferences(db: Database.Database): void {
    db.exec(`
        CREATE TABLE workspace_references (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE ON UPDATE CASCADE,
            datasource_id TEXT NOT NULL,
            table_name TEXT NOT NULL,
            alias TEXT
        );
        CREATE INDEX workspace_references_by_workspace ON workspace_references(workspace_id);
        CREATE INDEX workspace_references_by_source ON workspace_references(datasource_id, table_name, alias);
        CREATE TABLE pending_workspace_references (
            workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE ON UPDATE CASCADE,
            unavailable INTEGER NOT NULL DEFAULT 0
        );
        CREATE TRIGGER queue_workspace_insert AFTER INSERT ON workspaces BEGIN
            INSERT INTO pending_workspace_references(workspace_id) VALUES (NEW.id)
            ON CONFLICT(workspace_id) DO UPDATE SET unavailable = 0;
        END;
        CREATE TRIGGER queue_workspace_change AFTER UPDATE OF document ON workspaces BEGIN
            INSERT INTO pending_workspace_references(workspace_id) VALUES (NEW.id)
            ON CONFLICT(workspace_id) DO UPDATE SET unavailable = 0;
        END;
        INSERT INTO pending_workspace_references(workspace_id) SELECT id FROM workspaces;
    `)
    new WorkspaceReferenceIndex(db).backfill()
}

export class WorkspaceReferenceIndex {
    readonly #db: Database.Database
    readonly #insert
    readonly #clear
    readonly #complete
    readonly #pending

    constructor(db: Database.Database) {
        this.#db = db
        this.#insert = db.prepare("INSERT INTO workspace_references(workspace_id, datasource_id, table_name, alias) VALUES (?, ?, ?, ?)")
        this.#clear = db.prepare("DELETE FROM workspace_references WHERE workspace_id = ?")
        this.#complete = db.prepare("DELETE FROM pending_workspace_references WHERE workspace_id = ?")
        this.#pending = db.prepare<[], { id: string; document: string }>(`
            SELECT w.id, w.document FROM pending_workspace_references AS p
            CROSS JOIN workspaces AS w ON w.id = p.workspace_id WHERE p.unavailable = 0 LIMIT 32
        `)
    }

    record(id: string, document: WorkspaceDocument) {
        this.#clear.run(id)
        for (const action of document.apiActions ?? []) {
            this.#insert.run(id, action.datasourceId, action.operationId, null)
        }
        for (const query of document.queries) {
            const aliases = [...(query.lookup?.fields ?? []), ...(query.aggregates ?? [])]
            if (query.timeBucket) aliases.push(query.timeBucket)
            if (!aliases.length) this.#insert.run(id, query.datasourceId, query.table, null)
            for (const { as } of aliases) this.#insert.run(id, query.datasourceId, query.table, as)
        }
        this.#complete.run(id)
    }

    // A direct restore may bypass WorkspaceStore. Rebuild only the rows marked by the triggers.
    backfill() {
        for (let batch = this.#pending.all(); batch.length; batch = this.#pending.all()) {
            for (const { id, document } of batch) {
                let parsed: WorkspaceDocument
                try {
                    parsed = storedWorkspaceDocumentSchema.parse(JSON.parse(document))
                } catch {
                    // Preserve the original and block destructive checks until it is repaired or removed.
                    this.#db.prepare("UPDATE pending_workspace_references SET unavailable = 1 WHERE workspace_id = ?").run(id)
                    continue
                }
                this.record(id, parsed)
            }
        }
    }

    private read<T>(operation: () => T): T {
        const check = () => {
            this.backfill()
            if (this.#db.prepare("SELECT 1 FROM pending_workspace_references LIMIT 1").get()) {
                throw new ServiceError("conflict", "存在无法读取的工作台，请先修复后再修改数据源。", "workspace_document_unavailable")
            }
            return operation()
        }
        return this.#db.inTransaction ? check() : this.#db.transaction(check).immediate()
    }

    usesDatasource(datasourceId: string): boolean {
        return this.read(() => Boolean(this.#db.prepare("SELECT 1 FROM workspace_references WHERE datasource_id = ? LIMIT 1").get(datasourceId)))
    }

    // Include recycled workspaces. A restored document may have a stale directory summary.
    connectionImpact(datasourceId: string) {
        type Reference = { id: string; title: string; revision: number; trashedAt: string | null }
        return this.read(() => this.#db.prepare<[string], Reference>(`
            SELECT w.id, json_extract(w.document,'$.title') AS title, w.revision, o.trashed_at AS trashedAt
            FROM workspaces w LEFT JOIN workspace_organization o ON o.id=w.id
            WHERE w.id IN (SELECT workspace_id FROM workspace_references WHERE datasource_id=?)
            ORDER BY o.trashed_at IS NOT NULL, w.id
        `).all(datasourceId).map(({ trashedAt, ...entry }) => trashedAt ? { ...entry, trashedAt } : entry))
    }

    activePage(datasourceId: string, cursor: number, limit: number) {
        return this.read(() => this.#db.prepare<[number, string, number], { id: string; cursor: number }>(`
            SELECT w.id, w.rowid AS cursor FROM workspaces w LEFT JOIN workspace_organization o ON o.id=w.id
            WHERE w.rowid>? AND o.trashed_at IS NULL AND EXISTS (
                SELECT 1 FROM workspace_references r WHERE r.workspace_id=w.id AND r.datasource_id=?
            ) ORDER BY w.rowid LIMIT ?
        `).all(cursor, datasourceId, limit))
    }

    lookupAliases(datasourceId: string) {
        return this.read(() => this.#db.prepare<[string], { tableName: string; alias: string }>(
            "SELECT table_name AS tableName, alias FROM workspace_references WHERE datasource_id = ? AND alias IS NOT NULL",
        ).all(datasourceId))
    }
}
