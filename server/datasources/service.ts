import { describeCompiledQuery } from "./query-details.js"
import { hasAccessPolicy, tablePolicy } from "../../shared/schemas/source-access.js"
import { relationCheck, suggestRelations } from "./relation-insights.js"
import { PROFILE_LIMIT, relationCheckSchema, type ProfileRequest, type SuggestedRelation } from "../../shared/schemas/source-insights.js"
import { requireAnalysis, summarizeField } from "./field-profile.js"
import { querySchema } from "../../shared/schemas/workspace-query.js"
import { datasourceFieldType } from "./field-capabilities.js"
import { isAbsolute } from "node:path"
import { effectiveAccess, checkAccessConfig, maskResults, restricted } from "./access-policy.js"
import { realpathSync } from "node:fs"
import type { CreateOperation } from "../create-operation.js"
import { randomUUID } from "node:crypto"
import type { DatasourceInput, PublicDatasource } from "../../shared/schemas/datasource.js"
import { validateRules } from "./semantics.js"
import { compareCatalog, snapshot, tableFingerprint } from "./catalog-diff.js"
import type { DatasourcePreferences, DatasourceSchema, SchemaRead } from "../../shared/schemas/datasource-metadata.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { ChartQueryParams } from "../../shared/schemas/workspace-query.js"
import type { TableQueryParams } from "../../shared/schemas/table-query.js"
import { ServiceError } from "../errors.js"
import type { DatasourceCatalog } from "./catalog.js"
import type {
    ChartLinkConstraint, CompiledQuery, Datasource, DatasourceAccess, ParentConstraint, QueryExecutionOptions, QueryResultMode, QueryRow, RowIdentity, WorkspaceReferences,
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

type ReadOptions = QueryExecutionOptions & {
    prepared?: { id: string; schema: PreparedSchema }
    rowIdentity?: RowIdentity
    parent?: ParentConstraint
    table?: TableQueryParams
    chart?: ChartQueryParams
    link?: ChartLinkConstraint
}

type SourceCatalog = Pick<DatasourceCatalog, keyof DatasourceCatalog>
type SourceMetadata = Pick<MetadataStore, "read" | "save" | "baseline" | "accept" | "ruleHistory">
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
        let schema: SchemaRead
        try {
            if (source.engine === "sqlite") source = { ...source, config: { path: realpathSync(source.config.path) } }
            schema = await this.#access.describe(source, true)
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
                if (!schema.warnings.length) this.#metadata.accept(source.id, snapshot(schema))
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

    async profile(id: string, { table, field }: ProfileRequest, signal?: AbortSignal) {
        const schema = await this.describe(id, signal)
        const { column } = requireAnalysis(schema, table, field, this.#catalog.requireSource(id).engine)
        const type = datasourceFieldType(column.type, this.#catalog.requireSource(id).engine)
        const query = querySchema.parse({ id: "profile", datasourceId: id, table, fields: [field], limit: PROFILE_LIMIT })
        const rows = await this.execute(query, "rows", { prepared: { id, schema }, signal })
        this.assertCurrent(id, schema.preferences.revision, schema.fileRevision)
        return summarizeField(rows, field, type === "integer" || type === "number")
    }

    async validateRelation(id: string, input: SuggestedRelation, signal?: AbortSignal) {
        const source = this.#catalog.requireSource(id)
        const schema = await this.describe(id, signal)
        const query = relationCheck(schema, input, source)
        const current = () => this.assertCurrent(id, schema.preferences.revision, schema.fileRevision)
        current()
        try {
            const [stats] = await this.#access.execute(source, query, signal)
            current()
            const sampled = Number(stats?.sampled)
            const present = Number(stats?.present)
            const matched = Number(stats?.matched)
            return relationCheckSchema.parse({ sampled, matched, unmatched: present - matched, nulls: sampled - present })
        } catch (error) {
            if (error instanceof ServiceError) throw error
            throw new ServiceError("unavailable", "关联验证失败，请核对字段类型和表结构。")
        }
    }

    async describeCatalog(id: string, signal?: AbortSignal) {
        const schema = await this.describe(id, signal)
        const suggestions = suggestRelations(schema, this.#catalog.requireSource(id).engine)
        const tables = schema.tables.map(table => ({ ...table, fingerprint: tableFingerprint(table) }))
        return { ...schema, tables, suggestions, ruleHistory: this.#metadata.ruleHistory(id),
            catalog: compareCatalog(schema, this.#metadata.baseline(id)) }
    }

    async acceptCatalog(id: string, version: string, assertCurrent: () => void) {
        const schema = await this.describe(id)
        const current = snapshot(schema)
        return this.#catalog.write(() => {
            assertCurrent()
            this.#catalog.requireSource(id)
            this.assertCurrent(id, schema.preferences.revision, schema.fileRevision)
            if (schema.warnings.length || version !== current.version)
                throw new ServiceError("conflict", "结构不完整或已发生变化，请刷新后确认。")
            this.#metadata.accept(id, current)
            return compareCatalog(schema, current)
        })
    }

    policy(id: string) { return this.#metadata.read(id).access }

    async updateMetadata(id: string, preferences: DatasourcePreferences, assertCurrent?: () => void,
        validateSchema?: (schema: DatasourceSchema) => void): Promise<DatasourcePreferences> {
        const schema = await this.describe(id)
        assertCurrent?.()
        validateSchema?.(schema)
        const prior = new Map(schema.preferences.relations.map((relation) => [relation.id, relation]))
        const changed = preferences.relations.filter((relation) => JSON.stringify(prior.get(relation.id)) !== JSON.stringify(relation))
        if (preferences.revision !== schema.preferences.revision)
            throw new ServiceError("conflict", "数据源说明已在其他页面更新，请重新读取后再保存。")
        if (preferences.semantics) validateRules(schema, preferences.semantics)
        else if (schema.preferences.semantics) preferences = { ...preferences, semantics: schema.preferences.semantics }
        const priorAccess = schema.preferences.access
        if (!preferences.access && priorAccess) preferences = { ...preferences, access: priorAccess }
        if (JSON.stringify(preferences.access) !== JSON.stringify(priorAccess)) {
            checkAccessConfig(preferences.access, schema.tables, this.#catalog.requireSource(id).engine)
        }
        if (schema.fileRevision !== undefined && changed.length) {
            if (changed.some(r => tablePolicy(priorAccess, r.fromTable) || tablePolicy(priorAccess, r.toTable))) restricted()
            await this.#snapshots.validateRelations(id, changed)
        }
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

    async execute(query: WorkspaceQuery, resultMode: QueryResultMode = "rows", options: ReadOptions = {}): Promise<QueryRow[]> {
        return this.withQuery(query, resultMode, options, async (source, compiled) => {
            const rows = await this.#access.execute(source, compiled, options.signal)
            if (compiled.masks) maskResults(rows, compiled.masks)
            return rows
        })
    }

    async queryDetails(query: WorkspaceQuery, mode: QueryResultMode, options: ReadOptions) {
        let visible = false
        return this.withQuery(query, mode, options,
            (source, compiled) => describeCompiledQuery(source.engine, query, mode, options, compiled, visible),
            allowed => { visible = allowed })
    }

    private async withQuery<T>(query: WorkspaceQuery, resultMode: QueryResultMode, options: ReadOptions,
        consume: (source: Datasource, compiled: CompiledQuery) => T | Promise<T>, inspect?: (visible: boolean) => void) {
        const source = this.#catalog.requireSource(query.datasourceId)
        try {
            const prepared = options.prepared?.id === source.id ? options.prepared.schema : undefined
            const fileRevision = source.engine === "file" ? prepared?.fileRevision ?? this.#snapshots.revision(source.id) : undefined
            const schema = prepared ?? await this.#access.describe(source, true, options.signal)
            // A deletion while reading metadata must not reopen the released connection pool.
            if (!prepared && !this.#catalog.getPublic(source.id)) throw new ServiceError("not_found", "Datasource not found")
            const needsRelations = query.sql || query.lookup || options.parent
            const preferences = this.#metadata.read(source.id)
            if (prepared && preferences.revision !== prepared.preferences.revision) {
                throw new ServiceError("conflict", "权限已变化，请重新加载。", "workspace_source_changed")
            }
            const checkCurrent = () => {
                this.assertCurrent(source.id, preferences.revision, fileRevision)
            }
            checkCurrent()
            const relations = needsRelations && preferences
                ? getQueryRelations(schema.tables, preferences.relations, source.engine, source.id)
                : []
            const access = effectiveAccess(preferences.access, schema.tables, source.engine)
            const tables = hasAccessPolicy(access) ? schema.tables.filter(t =>
                t.kind === "table" || (t.kind === "view" && access.tables.some(rule => rule.name === t.name && rule.read === true))) : schema.tables
            const compiled = compileQuery(source, query, tables, resultMode, relations, { ...options, access, inspect })
            const result = await consume(source, compiled)
            checkCurrent()
            return result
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
        const access = this.policy(id)
        if (tablePolicy(access, relation.fromTable) || tablePolicy(access, relation.toTable)) restricted()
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
