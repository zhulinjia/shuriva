import { createHash } from "node:crypto"
import { datasourceInputSchema, isApiEngine, type ListedDatasource, type PublicDatasource } from "../../shared/schemas/datasource.js"
import { ServiceError } from "../errors.js"
import type { Storage } from "../storage.js"
import type { Datasource } from "./contracts.js"

type DatasourceRow = PublicDatasource & { encrypted_config: string }

type CatalogStorage = Pick<Storage, "db" | "open" | "seal">

export class DatasourceCatalog {
    readonly #storage: CatalogStorage

    constructor(storage: CatalogStorage) {
        this.#storage = storage
    }

    requireSource(id: string): Datasource {
        const row = this.#storage.db.prepare<[string], DatasourceRow>(
            "SELECT id, name, engine, encrypted_config FROM datasources WHERE id = ?",
        ).get(id)
        if (!row) throw new ServiceError("not_found", "Datasource not found")
        if (isApiEngine(row.engine)) throw new ServiceError("forbidden", "请使用 API 接口执行此操作。")
        if (row.engine === "file") return { id, name: row.name, engine: "file", config: {} }
        const input = datasourceInputSchema.parse({ name: row.name, engine: row.engine, config: this.#storage.open(row.encrypted_config) })
        return { id, ...input }
    }

    getPublic(id: string) {
        return this.#storage.db.prepare<[string], PublicDatasource>("SELECT id, name, engine FROM datasources WHERE id = ?").get(id) ?? null
    }

    // A connection replacement invalidates object references even when the new schema is identical.
    connectionStamp(id: string) {
        const row = this.#storage.db.prepare<[string], { encrypted_config: string }>(
            "SELECT encrypted_config FROM datasources WHERE id = ?",
        ).get(id)
        if (!row) throw new ServiceError("not_found", "Datasource not found")
        return createHash("sha256").update(row.encrypted_config).digest("base64url")
    }

    list() {
        return this.#storage.db.prepare<[], ListedDatasource>(
            "SELECT id, name, engine, created_at AS createdAt FROM datasources ORDER BY created_at DESC",
        ).all()
    }

    insert(source: Datasource): void {
        this.#storage.db.prepare("INSERT INTO datasources(id, name, engine, encrypted_config, created_at) VALUES (?, ?, ?, ?, ?)")
            .run(source.id, source.name, source.engine, this.#storage.seal(source.config), new Date().toISOString())
    }

    updateConnection(source: Exclude<Datasource, { engine: "file" }>): void {
        const result = this.#storage.db.prepare("UPDATE datasources SET name=?, encrypted_config=? WHERE id=? AND engine=?")
            .run(source.name, this.#storage.seal(source.config), source.id, source.engine)
        if (!result.changes) throw new ServiceError("conflict", "连接已变化，请重新读取。")
    }

    remove(id: string): void {
        if (!this.#storage.db.prepare("DELETE FROM datasources WHERE id = ?").run(id).changes) throw new ServiceError("not_found", "Datasource not found")
    }

    getScope(id: string) {
        return this.#storage.db.prepare<[string], { engine: PublicDatasource["engine"]; revision: number }>(
            `SELECT d.engine, COALESCE(m.revision, 0) AS revision FROM datasources AS d
             LEFT JOIN datasource_metadata AS m ON m.datasource_id = d.id WHERE d.id = ?`,
        ).get(id)
    }

    queueCleanup(id: string) {
        return this.#storage.db.prepare("INSERT OR IGNORE INTO file_source_cleanup(id) VALUES(?)").run(id)
    }

    cleanups() {
        return this.#storage.db.prepare<[], { id: string }>("SELECT id FROM file_source_cleanup").all()
    }

    hasCleanup(id: string) {
        return Boolean(this.#storage.db.prepare("SELECT 1 FROM file_source_cleanup WHERE id = ?").get(id))
    }

    finishCleanup(id: string) {
        return this.#storage.db.prepare("DELETE FROM file_source_cleanup WHERE id = ?").run(id)
    }

    write<T>(operation: () => T): T {
        return this.#storage.db.transaction(operation).immediate()
    }
}
