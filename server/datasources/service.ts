import { checkValuePolicy } from "./value-policy.js"
import type { DictionaryAssessment } from "./dictionary-policy.js"
import { allExportFields, probeOutput } from "./contracts.js"
import { readSampleFields } from "./schemas/inspection-policy.js"
import { describeCompiledQuery } from "./query-details.js"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import type { ApiService } from "./api/service.js"
export { preflightApi, snapshotQuery } from "./api/snapshot-query.js"
import { queryDialect } from "./dialects/sql.js"
import { relationCheck, suggestRelations } from "./relation-insights.js"
import { PROFILE_LIMIT, relationCheckSchema, type ProfileRequest, type SuggestedRelation } from "../../shared/schemas/source-insights.js"
import { requireAnalysis, summarizeField } from "./field-profile.js"
import { queryOperation, querySchema } from "../../shared/schemas/workspace-query.js"
import { datasourceFieldType } from "./field-capabilities.js"
import { checkAccessConfig, guardJoin } from "./access-policy.js"
import { realpathSync } from "node:fs"
import type { CreateOperation } from "../create-operation.js"
import { randomUUID } from "node:crypto"
import type { DatasourceInput, PublicDatasource } from "../../shared/schemas/datasource.js"
import { compareCatalog, snapshot, tableFingerprint } from "./catalog-diff.js"
import type { DatasourcePreferences, DatasourceSchema, SchemaRead } from "../../shared/schemas/datasource-metadata.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"
import type { DatasourceCatalog } from "./catalog.js"
import type {
    CompiledQuery, Datasource, DatasourceAccess, QueryResultMode, QueryRow, WorkspaceReferences,
} from "./contracts.js"
import type { FileRelationMapping } from "../../shared/schemas/file-import.js"
import type { FileSnapshots } from "./files/snapshot.js"
import { relationExists } from "./metadata.js"
import type { MetadataStore } from "./metadata-store.js"
import { compileRead, type ReadOptions } from "./query-read.js"
import type { InspectionTarget } from "./inspect-field.js"
import type { SourceDictionaries } from "./source-dictionaries.js"
import type { DictionaryMapping, DictionaryRequest, SourceDictionary } from "../../shared/schemas/source-dictionary.js"

export type BindingRevisions = ReadonlyMap<string, { snapshot?: number; metadata: number }>
export { snapshot as sourceSnapshot } from "./catalog-diff.js"

type SourceCatalog = Pick<DatasourceCatalog, keyof DatasourceCatalog>
type SourceMetadata = Pick<MetadataStore, "initialize" | "read" | "save" | "baseline" | "accept">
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
        private readonly remote?: ApiService,
        private readonly dictionaries?: SourceDictionaries,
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
    readonly canSampleInspection = readSampleFields()
    canExtendInspection(target: Pick<InspectionTarget, "id" | "table" | "field">) {
        return this.dictionaries?.canExtendInspection(target) === true
    }
    get api() {
        if (!this.remote) throw new ServiceError("unavailable", "API 服务不可用。")
        return this.remote
    }
    private apiSource(id: string) {
        return !!this.remote && isApiEngine(this.#catalog.getPublic(id)?.engine ?? "")
    }
    getPublic(id: string) { return this.#catalog.getPublic(id) }
    connectionStamp(id: string) { return this.#catalog.connectionStamp(id) }
    async close() {
        const pending = this.remote?.close()
        const drained = this.#snapshots.close()
        try {
            await this.#access.close()
        } finally {
            await Promise.all([drained, pending])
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
                this.#metadata.initialize(source.id, schema.tables)
                if (!schema.warnings.length) this.#metadata.accept(source.id, snapshot(schema))
                const saved = { id: source.id, name: source.name, engine: source.engine }
                return operation?.complete(saved) ?? saved
            })
        } finally {
            if (!this.#catalog.getPublic(source.id)) await this.#access.release(source.id)
        }
    }

    async describe(id: string, signal?: AbortSignal): Promise<DatasourceSchema> {
        if (this.apiSource(id)) return this.api.describe(id)
        const preferences = this.#metadata.read(id)
        const source = this.#catalog.requireSource(id)
        try {
            const fileRevision = source.engine === "file" ? this.#snapshots.revision(id) : undefined
            const schema = await this.#access.describe(source, true, signal)
            this.assertCurrent(id, preferences.revision, fileRevision)
            const current = { ...schema, preferences, ...(fileRevision !== undefined && { fileRevision }) }
            const dictionaries = this.dictionaries?.summaries(source, current)
            return dictionaries?.length ? { ...current, dictionaries } : current
        } catch (error) {
            if (error instanceof ServiceError) throw error
            throw new ServiceError("unavailable", "Datasource unavailable")
        }
    }

    async profile(id: string, { table, field }: ProfileRequest, signal?: AbortSignal) {
        const schema = await this.describe(id, signal)
        const { column } = requireAnalysis(schema, table, field, this.#catalog.requireSource(id).engine)
        const type = datasourceFieldType(column.type, this.#catalog.requireSource(id).engine)
        const { quote } = queryDialect(this.#catalog.requireSource(id).engine)
        const query = querySchema.parse({ id: "profile", datasourceId: id, operation: queryOperation, table,
            sql: "SELECT " + quote(field) + " FROM " + quote(table), fields: [field], limit: PROFILE_LIMIT })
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
        if (this.apiSource(id)) return this.api.describe(id)
        const schema = await this.describe(id, signal)
        const suggestions = suggestRelations(schema, this.#catalog.requireSource(id).engine)
        const tables = schema.tables.map(table => ({ ...table, fingerprint: tableFingerprint(table),
            columns: table.columns.map(({ enumValues: _labels, ...column }) => column) }))
        return { ...schema, tables, suggestions,
            catalog: compareCatalog(schema, this.#metadata.baseline(id)) }
    }

    private async withDictionary(id: string, input: DictionaryRequest, signal: AbortSignal, write: boolean,
        run: (dictionaries: SourceDictionaries, source: Datasource, schema: DatasourceSchema) => SourceDictionary) {
        const dictionaries = this.dictionaries
        if (!dictionaries || this.apiSource(id)) throw new ServiceError("forbidden", "此来源不支持字段映射。")
        const schema = await this.describe(id, signal)
        const current = () => {
            signal.throwIfAborted()
            this.assertCurrent(id, input.metadataRevision, input.fileRevision)
            return run(dictionaries, this.#catalog.requireSource(id), schema)
        }
        return write ? this.#catalog.write(current) : current()
    }

    readDictionary(target: InspectionTarget, signal: AbortSignal) {
        return this.withDictionary(target.id, target, signal, false,
            (store, source, schema) => store.read(source, schema, target))
    }

    dictionaryCurrent(target: InspectionTarget, expected: SourceDictionary) {
        return this.isScopeCurrent(target.id, target.metadataRevision, target.fileRevision) &&
            !!this.dictionaries?.isCurrent(target.id, expected)
    }

    mergeDictionary(target: InspectionTarget, expected: SourceDictionary, additions: DictionaryMapping[], signal: AbortSignal,
        check: () => void, assessment?: DictionaryAssessment) {
        return this.withDictionary(target.id, target, signal, true, (store, source, schema) => {
            check()
            return store.merge(source, schema, target, expected, additions, assessment)
        })
    }

    updateDictionary(id: string, request: DictionaryRequest, signal: AbortSignal, check: () => void) {
        return this.withDictionary(id, request, signal, !!request.change, (store, source, schema) => {
            check()
            return store.manage(source, schema, request)
        })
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
        validateSchema?: (schema: DatasourceSchema) => void, origin?: "analysis"): Promise<DatasourcePreferences> {
        if (this.apiSource(id)) throw new ServiceError("forbidden", "请在接口设置中修改说明和授权。")
        const schema = await this.describe(id)
        assertCurrent?.()
        validateSchema?.(schema)
        const prior = new Map(schema.preferences.relations.map((relation) => [relation.id, relation]))
        const changed = preferences.relations.filter((relation) => JSON.stringify(prior.get(relation.id)) !== JSON.stringify(relation))
        if (preferences.revision !== schema.preferences.revision)
            throw new ServiceError("conflict", "数据源说明已在其他页面更新，请重新读取后再保存。")
        if (origin !== "analysis") checkValuePolicy(schema.preferences, preferences)
        const priorAccess = schema.preferences.access
        if (JSON.stringify(preferences.access) !== JSON.stringify(priorAccess)) {
            checkAccessConfig(preferences.access, schema.tables)
        }
        if (schema.fileRevision !== undefined && changed.length) {
            for (const relation of changed) for (const { from, to } of relation.mappings) {
                guardJoin(preferences.access, relation.fromTable, from, relation.toTable, to)
            }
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

    async prepareRead(query: WorkspaceQuery, signal?: AbortSignal, options: ReadOptions = {}, mode: QueryResultMode = "rows") {
        if (query.api) throw new ServiceError("invalid_input", "接口查询不使用数据库预检。")
        return this.withQuery(query, mode, { ...options, signal }, (source, compiled) =>
            this.checkOutput(source, compiled, mode === "rows" ? query.fields : ["count"], signal))
    }

    private async checkOutput(source: Datasource, compiled: CompiledQuery, fields: readonly string[], signal?: AbortSignal) {
        if (!this.#access.prepare) throw new ServiceError("unavailable", "当前数据库驱动不提供只读预检。")
        const description = await this.#access.prepare(source, compiled, signal)
        if (description.parameterCount != null && description.parameterCount !== compiled.parameters.length) {
            throw new ServiceError("invalid_input", "SQL 参数数量与目标数据库要求不一致，请核对参数绑定。", "sql_invalid")
        }
        if (description.columns.length !== fields.length ||
            description.columns.some((column, i) => column.name !== fields[i])) {
            throw new ServiceError("invalid_input", "目标数据库返回的列名或顺序与查询绑定不一致，请使用明确且唯一的别名。", "sql_invalid")
        }
        return description
    }

    async execute(query: WorkspaceQuery, resultMode: QueryResultMode = "rows", options: ReadOptions = {}): Promise<QueryRow[]> {
        return this.withQuery(query, resultMode, options, async (source, compiled, checkCurrent) => {
            const sampled = options[probeOutput]
            const fields = resultMode !== "rows" ? ["count"] : sampled === undefined ? options[allExportFields] ?? query.fields : [sampled]
            await this.checkOutput(source, compiled, fields, options.signal)
            checkCurrent()
            options.signal?.throwIfAborted()
            return this.#access.execute(source, compiled, options.signal)
        })
    }

    async queryDetails(query: WorkspaceQuery, mode: QueryResultMode, options: ReadOptions) {
        let visible = false
        return this.withQuery(query, mode, options,
            (source, compiled) => describeCompiledQuery(source.engine, query, mode, options, compiled, visible),
            allowed => { visible = allowed })
    }

    private async withQuery<T>(query: WorkspaceQuery, resultMode: QueryResultMode, options: ReadOptions,
        consume: (source: Datasource, compiled: CompiledQuery, checkCurrent: () => void) => T | Promise<T>, inspect?: (visible: boolean) => void) {
        if (query.api) throw new ServiceError("forbidden", "接口查询不能通过数据库执行。")
        const preferences = this.#metadata.read(query.datasourceId)
        const source = this.#catalog.requireSource(query.datasourceId)
        try {
            const prepared = options.prepared?.id === source.id ? options.prepared.schema : undefined
            const fileRevision = source.engine === "file" ? prepared?.fileRevision ?? this.#snapshots.revision(source.id) : undefined
            const schema = prepared ?? await this.#access.describe(source, true, options.signal)
            // A deletion while reading metadata must not reopen the released connection pool.
            if (!prepared && !this.#catalog.getPublic(source.id)) throw new ServiceError("not_found", "Datasource not found")
            if (prepared && preferences.revision !== prepared.preferences.revision) {
                throw new ServiceError("conflict", "权限已变化，请重新加载。", "workspace_source_changed")
            }
            const checkCurrent = () => {
                this.assertCurrent(source.id, preferences.revision, fileRevision)
            }
            checkCurrent()
            const compiled = compileRead(source, query, schema, preferences, resultMode, options, inspect)
            const result = await consume(source, compiled, checkCurrent)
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
        for (const { from, to } of relation.mappings) guardJoin(access, relation.fromTable, from, relation.toTable, to)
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
            this.dictionaries?.remove(id)
            this.#catalog.remove(id)
            return source.engine === "file"
        })
        try {
            this.remote?.pages.prune(() => true, id)
            await this.#access.release(id)
        } catch {
            throw new ServiceError("unavailable", "数据源已删除，但关闭连接池失败。", "datasource_pool_close_failed")
        }
        if (cleanup) this.finishFileCleanup(id)
    }
}
