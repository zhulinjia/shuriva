import { isAbsolute } from "node:path"
import { realpathSync } from "node:fs"
import type { CreateOperation } from "../create-operation.js"
import { randomUUID } from "node:crypto"
import type { DatasourceInput, PublicDatasource } from "../../shared/schemas/datasource.js"
import type { DatasourcePreferences, DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { ChartQueryParams } from "../../shared/schemas/workspace-query.js"
import type { TableQueryParams } from "../../shared/schemas/table-query.js"
import { ServiceError } from "../errors.js"
import type { DatasourceCatalog } from "./catalog.js"
import type {
    ChartLinkConstraint, Datasource, DatasourceAccess, ParentConstraint, QueryExecutionOptions, QueryResultMode, QueryRow, RowIdentity, WorkspaceReferences,
} from "./contracts.js"
import type { FileRelationMapping } from "../../shared/schemas/file-import.js"
import type { FileSnapshots } from "./files/snapshot.js"
import { relationExists } from "./metadata.js"
import type { MetadataStore } from "./metadata-store.js"
import { compileQuery, getQueryRelations } from "./query.js"

type PreparedSchema = Pick<DatasourceSchema, "tables" | "fileRevision"> & {
    preferences: Pick<DatasourcePreferences, "revision" | "relations">
}

export type BindingRevisions = ReadonlyMap<string, { snapshot?: number; metadata: number }>

type SourceCatalog = Pick<DatasourceCatalog, keyof DatasourceCatalog>
type SourceMetadata = Pick<MetadataStore, "read" | "save">
type SourceSnapshots = Pick<FileSnapshots, "revision" | "remove" | "validateRelations" | "previewRelation" | "close">

export class DatasourceService {
    readonly #catalog: SourceCatalog
    readonly #metadata: SourceMetadata
    readonly #snapshots: SourceSnapshots
    readonly #access: DatasourceAccess
    readonly #references: Pick<WorkspaceReferences, "usesDatasource">

    constructor(
        catalog: SourceCatalog,
        metadata: SourceMetadata,
        snapshots: SourceSnapshots,
        access: DatasourceAccess,
        references: Pick<WorkspaceReferences, "usesDatasource">,
    ) {
        this.#catalog = catalog
        this.#metadata = metadata
        this.#snapshots = snapshots
        this.#access = access
        this.#references = references
        for (const { id } of catalog.cleanups()) {
            try { this.finishFileCleanup(id) } catch { /* Retain the durable entry for the next attempt. */ }
        }
    }

    list() { return this.#catalog.list() }
    getPublic(id: string) { return this.#catalog.getPublic(id) }
    async close() {
        const drained = this.#snapshots.close()
        try {
            await this.#access.close()
        } finally {
            await drained
        }
    }

    async create(input: DatasourceInput, operation?: CreateOperation, assertCurrent?: () => void): Promise<PublicDatasource> {
        let source: Datasource = { ...input, id: randomUUID() }
        try {
            if (source.engine === "sqlite") source = { ...source, config: { path: realpathSync(source.config.path) } }
            await this.#access.describe(source, false)
        } catch {
            await this.#access.release(source.id)
            throw new ServiceError("invalid_input", "Could not read datasource schema. Verify its connection and read permissions.")
        }
        try {
            return this.#catalog.write(() => {
                assertCurrent?.()
                const replay = operation?.replay<PublicDatasource>()
                if (replay) return replay
                this.#catalog.insert(source)
                const saved = { id: source.id, name: source.name, engine: source.engine }
                return operation?.complete(saved) ?? saved
            })
        } finally {
            if (!this.#catalog.getPublic(source.id)) await this.#access.release(source.id)
        }
    }

    async rebindSqlite(id: string, path: string, assertCurrent?: () => void) {
        const current = this.#catalog.requireSource(id)
        if (current.engine !== "sqlite" || isAbsolute(current.config.path))
            throw new ServiceError("conflict", "仅历史相对路径连接需要重新绑定。")
        if (!isAbsolute(path)) throw new ServiceError("invalid_input", "请填写原数据库的绝对路径。")
        let canonical: string
        try {
            canonical = realpathSync(path)
            await this.#access.describe({ ...current, config: { path: canonical } }, false)
        } catch {
            throw new ServiceError("invalid_input", "无法读取指定的数据库，请核对原文件。")
        }
        return this.#catalog.write(() => {
            assertCurrent?.()
            const latest = this.#catalog.requireSource(id)
            if (latest.engine !== "sqlite" || latest.config.path !== current.config.path)
                throw new ServiceError("conflict", "连接已在其他页面修改。")
            this.#catalog.setConfig(id, { path: canonical })
            return { id, name: current.name, engine: current.engine }
        })
    }

    async describe(id: string, signal?: AbortSignal): Promise<DatasourceSchema> {
        const source = this.#catalog.requireSource(id)
        try {
            const fileRevision = source.engine === "file" ? this.#snapshots.revision(id) : undefined
            const schema = await this.#access.describe(source, true, signal)
            if (fileRevision !== undefined && this.#snapshots.revision(id) !== fileRevision) {
                throw new ServiceError("conflict", "文件数据源已更新，请刷新结构后重试。")
            }
            return { ...schema, preferences: this.#metadata.read(id), ...(fileRevision !== undefined && { fileRevision }) }
        } catch (error) {
            if (error instanceof ServiceError) throw error
            throw new ServiceError("unavailable", "Datasource unavailable")
        }
    }

    async updateMetadata(id: string, preferences: DatasourcePreferences, assertCurrent?: () => void): Promise<DatasourcePreferences> {
        const schema = await this.describe(id)
        assertCurrent?.()
        const prior = new Map(schema.preferences.relations.map((relation) => [relation.id, relation]))
        const changed = preferences.relations.filter((relation) => JSON.stringify(prior.get(relation.id)) !== JSON.stringify(relation))
        if (preferences.revision !== schema.preferences.revision)
            throw new ServiceError("conflict", "数据源说明已在其他页面更新，请重新读取后再保存。")
        if (schema.fileRevision !== undefined && changed.length) await this.#snapshots.validateRelations(id, changed)
        return this.#catalog.write(() => {
            assertCurrent?.()
            if (!this.#catalog.getPublic(id)) throw new ServiceError("not_found", "数据源不存在。")
            if (schema.fileRevision !== undefined && this.#snapshots.revision(id) !== schema.fileRevision)
                throw new ServiceError("conflict", "文件数据源已更新，请刷新结构后重试。")
            if (preferences.revision !== this.#metadata.read(id).revision)
                throw new ServiceError("conflict", "数据源说明已在其他页面更新，请重新读取后再保存。")
            if (changed.some((relation) => !relationExists(relation, schema.tables))) {
                throw new ServiceError("invalid_input", "关联的表或字段不存在，请刷新结构后重新选择。")
            }
            return this.#metadata.save(id, preferences)
        })
    }

    async execute(query: WorkspaceQuery, resultMode: QueryResultMode = "rows",
        options: QueryExecutionOptions & {
            prepared?: { id: string; schema: PreparedSchema }
            rowIdentity?: RowIdentity
            parent?: ParentConstraint
            table?: TableQueryParams
            chart?: ChartQueryParams
            link?: ChartLinkConstraint
        } = {}): Promise<QueryRow[]> {
        const source = this.#catalog.requireSource(query.datasourceId)
        try {
            const prepared = options.prepared?.id === source.id ? options.prepared.schema : undefined
            const fileRevision = source.engine === "file" ? prepared?.fileRevision ?? this.#snapshots.revision(source.id) : undefined
            const schema = prepared ?? await this.#access.describe(source, true, options.signal)
            // A deletion while reading metadata must not reopen the released connection pool.
            if (!prepared && !this.#catalog.getPublic(source.id)) throw new ServiceError("not_found", "Datasource not found")
            const needsRelations = query.lookup || options.parent
            const preferences = prepared?.preferences ?? (needsRelations ? this.#metadata.read(source.id) : undefined)
            const checkCurrent = () => {
                if (preferences) this.assertCurrent(source.id, preferences.revision, fileRevision)
                else if (fileRevision !== undefined && this.#snapshots.revision(source.id) !== fileRevision) {
                    throw new ServiceError("conflict", "文件已更新，请刷新后重试。", "file_source_changed")
                }
            }
            checkCurrent()
            const relations = needsRelations && preferences
                ? getQueryRelations(schema.tables, preferences.relations, source.engine, source.id)
                : []
            const compiled = compileQuery(source, query, schema.tables, resultMode, relations, options)
            const rows = await this.#access.execute(source, compiled, options.signal)
            checkCurrent()
            return rows
        } catch (error) {
            if (error instanceof ServiceError) throw error
            throw new ServiceError("unavailable", "Query failed. Check datasource access and workspace configuration.")
        }
    }

    isScopeCurrent(id: string, metadataRevision: number, fileRevision?: number): boolean {
        const current = this.#catalog.getScope(id)
        if (!current || current.revision !== metadataRevision) return false
        if (current.engine !== "file") return fileRevision === undefined
        if (fileRevision === undefined) return false
        try {
            return this.#snapshots.revision(id) === fileRevision
        } catch {
            return false
        }
    }

    private assertCurrent(id: string, metadata: number, snapshot?: number): void {
        if (this.isScopeCurrent(id, metadata, snapshot)) return
        if (snapshot !== undefined) throw new ServiceError("conflict", "文件或表关系已更新，请刷新后重试。", "file_source_changed")
        throw new ServiceError("conflict", "数据源范围或表关系已更新，请刷新后重试。", "workspace_source_changed")
    }

    assertBindings(ids: Iterable<string>, revisions?: BindingRevisions): void {
        for (const id of ids) {
            if (!this.#catalog.getPublic(id)) throw new ServiceError("invalid_input", "A datasource does not exist")
        }
        for (const [id, checked] of revisions ?? []) this.assertCurrent(id, checked.metadata, checked.snapshot)
    }

    async previewRelation(id: string, relation: FileRelationMapping) {
        const source = this.#catalog.getScope(id)
        if (source?.engine !== "file") throw new ServiceError("invalid_input", "请选择一个文件数据源。")
        let revision: number
        try {
            revision = this.#snapshots.revision(id)
        } catch {
            throw new ServiceError("unavailable", "文件数据源暂时无法读取。")
        }
        const stats = await this.#snapshots.previewRelation(id, relation)
        if (!this.isScopeCurrent(id, source.revision, revision)) {
            throw new ServiceError("conflict", "文件或表关系已更新，请刷新后重新预览。", "file_source_changed")
        }
        return stats
    }

    private finishFileCleanup(id: string) {
        this.#snapshots.remove(id)
        this.#catalog.finishCleanup(id)
    }

    async remove(id: string, assertCurrent?: () => void): Promise<void> {
        const cleanup = this.#catalog.write(() => {
            assertCurrent?.()
            const source = this.#catalog.getPublic(id)
            if (!source) {
                if (this.#catalog.hasCleanup(id)) return true
                throw new ServiceError("not_found", "Datasource not found")
            }
            if (this.#references.usesDatasource(id)) throw new ServiceError("conflict", "Datasource is used by a workspace")
            if (source.engine === "file") this.#catalog.queueCleanup(id)
            this.#catalog.remove(id)
            return source.engine === "file"
        })
        try {
            await this.#access.release(id)
        } catch {
            throw new ServiceError("unavailable", "数据源已删除，但关闭连接池失败。", "datasource_pool_close_failed")
        }
        if (cleanup) this.finishFileCleanup(id)
    }
}
