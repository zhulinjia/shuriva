import { inspectField, inspectScriptField, type InspectionTarget, type InspectionMode, type ScriptInspectionMode,
    type ScriptInspectionTarget } from "../datasources/inspect-field.js"
import { dictionaryEligibility, type DictionaryClassification } from "../datasources/dictionary-policy.js"
import type { DictionarySummary, SourceDictionary } from "../../shared/schemas/source-dictionary.js"
import { fieldPolicy, tablePolicy } from "../../shared/schemas/source-access.js"
import { getWorkspacePrimaryKey } from "../../shared/datasource-metadata.js"
import type { ActionReference } from "../../shared/schemas/action-binding.js"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import { validationAccess } from "../datasources/access-policy.js"
import { ReadActionCatalog, type ReadAction } from "../actions/read-catalog.js"
import { labelSources } from "../../shared/datasource-labels.js"
import { createHash } from "node:crypto"
import { MAX_ASSISTANT_DATASOURCES, MAX_DIALOGUE_REF } from "../../shared/assistant-limits.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { bindingTables, buildAiMetadata, completeKeyTables } from "../datasources/ai-metadata.js"
import { preflightApi, type DatasourceService } from "../datasources/service.js"
import type { ReadOptions } from "../datasources/query-read.js"
import type { QueryResultMode } from "../datasources/contracts.js"
import { ServiceError } from "../errors.js"
import { datasourceFieldType } from "../datasources/field-capabilities.js"
import { resolveQueryTable } from "../datasources/query.js"
import { type WorkspaceBindingSource } from "../workspaces/runtime-validation.js"
import { aiFailure, waitForGeneration } from "./failure.js"
import type { WorkspaceToolDataset } from "./tools/types.js"

export type GenerationSources = Pick<DatasourceService, "getPublic" | "describe" | "isScopeCurrent"> &
    Partial<Pick<DatasourceService, "prepareRead" | "connectionStamp" | "execute" | "readDictionary" | "mergeDictionary" | "dictionaryCurrent" | "canExtendInspection" | "canSampleInspection">>
export type GenerationTarget = { sourceId: string; tableName: string; componentQuery?: WorkspaceQuery }
type SourceWarning = { name: string; message: string }
type ActionGrant = { sourceId: string; operation: ActionReference["operation"]; stamp: string }
type SampleGrant = Pick<InspectionTarget, "id" | "table" | "field">
type SourceVersion = Pick<GenerationSource, "id" | "metadataRevision" | "fileRevision">

function assertVersions(sources: GenerationSources, versions: Iterable<SourceVersion>, catalog: ReadActionCatalog, grants: ActionGrant[]) {
    for (const { sourceId, operation, stamp } of grants) {
        if (catalog.stamp(sourceId, operation) !== stamp) throw aiFailure("ai_source_scope_changed")
    }
    for (const { id, metadataRevision, fileRevision } of versions) {
        if (!sources.isScopeCurrent(id, metadataRevision, fileRevision)) throw aiFailure("ai_source_scope_changed")
    }
}

type DictionaryInfo = Pick<DictionarySummary, "count" | "disabled" | "reuse"> & { eligibility: ReturnType<typeof dictionaryEligibility> }
type GenerationSource = Omit<WorkspaceBindingSource, "relations"> & {
    dictionaryFields: Map<string, DictionaryInfo>
    sampleFields: Set<string>
    validationTables: WorkspaceBindingSource["tables"]
    apiActions?: DatasourceSchema["apiActions"]
    id: string
    name: string
    metadataRevision: number
    connectionStamp?: string
    objectDependencies: ReadonlyMap<string, string>
    dialogueStamp: string
    fileRevision?: number
    relations: ReturnType<typeof buildAiMetadata>["relations"]
    relationHash: string
    warnings: readonly string[]
}

// A table selection admits only that table. For a selected component, derive
// its additional dependencies from the current SQL against authorized metadata.
// The tool directory still lists just the base table, and the normal binding
// validator rechecks each new proposal against this restricted schema.
function restrictTables(metadata: ReturnType<typeof buildAiMetadata>, target: GenerationTarget,
    engine: WorkspaceBindingSource["engine"], access: WorkspaceBindingSource["access"]) {
    const base = metadata.tables.find(({ name }) => name === target.tableName)
    if (!base) throw aiFailure("ai_source_scope_changed")
    const query = target.componentQuery
    if (!query) return { tables: [base], relations: [] }
    try {
        if (query.table !== base.name || query.datasourceId !== target.sourceId) throw aiFailure("ai_source_scope_changed")
        const { dataset } = resolveQueryTable(query, metadata.tables, engine, metadata.relations, "", access)
        const dependencies = metadata.tables.flatMap(table => {
            const used = dataset.dependencies.get(table.name)
            if (!used || table.name === base.name) return []
            return [{ ...table, columns: table.columns.filter(c => used.has(c.name)) }]
        })
        return {
            tables: [base, ...dependencies],
            relations: metadata.relations.filter(r => r.id && dataset.relations.has(r.id)),
        }
    } catch {
        throw new ServiceError("invalid_input", "当前组件的 SQL 引用了不可用的表、字段或关系，请核对数据源和读取权限。", "ai_binding_unavailable")
    }
}

function isTruncated(warnings: readonly string[]) {
    return warnings.includes("tables_truncated") || warnings.includes("columns_truncated")
}

function digest(value: unknown) {
    return createHash("sha256").update(JSON.stringify(value)).digest("base64url")
}

const maxTaskStamps = Math.floor(MAX_DIALOGUE_REF / JSON.stringify([digest("")]).length)

function objectDependencies(tables: WorkspaceBindingSource["tables"], relations: GenerationSource["relations"]) {
    const endpoints = new Map<string, GenerationSource["relations"]>()
    for (const relation of relations) {
        for (const name of new Set([relation.fromTable, relation.toTable])) {
            const list = endpoints.get(name) ?? []
            list.push(relation)
            endpoints.set(name, list)
        }
    }
    return new Map(tables.map(table => {
        const enums = table.columns.flatMap(c => c.enumValues ? [[c.name, c.enumValues]] : [])
        return [table.name, digest([endpoints.get(table.name), enums])]
    }))
}

// A turn already bounds the selected sources. Saved-workspace checks may
// cover more, so keep at most one selection in flight. Each adapter still
// owns its own queue. Consume results in selection order, not completion order.
async function* describeSources<T extends { id: string }>(sources: GenerationSources, requested: T[], signal: AbortSignal) {
    for (let i = 0; i < requested.length; i += MAX_ASSISTANT_DATASOURCES) {
        const batch = requested.slice(i, i + MAX_ASSISTANT_DATASOURCES)
        const stop = new AbortController()
        const readSignal = AbortSignal.any([signal, stop.signal])
        try {
            const results = await waitForGeneration(() => Promise.all(batch.map(async source => {
                let schema: DatasourceSchema
                try {
                    schema = await sources.describe(source.id, readSignal)
                } catch (error) {
                    readSignal.throwIfAborted()
                    const denied = error instanceof ServiceError && error.code === "forbidden" && requested.length > 1
                    if (!denied && error instanceof ServiceError && error.code !== "unavailable") throw error
                    return { source, denied }
                }
                return { source, schema, connectionStamp: sources.connectionStamp?.(source.id) }
            })), signal)
            yield* results
        } catch (error) {
            stop.abort()
            throw error
        }
    }
}

export async function prepareSources(
    sources: GenerationSources,
    selectedIds: ReadonlySet<string>,
    signal: AbortSignal,
    target?: GenerationTarget,
    catalog = new ReadActionCatalog(),
) {
    if (target && !selectedIds.has(target.sourceId)) throw aiFailure("ai_source_scope_changed")
    const metadata = new Map<string, GenerationSource>()
    const warnings: SourceWarning[] = []
    let denied = 0
    const requested = Array.from(target ? [target.sourceId] : selectedIds, (id) => {
        signal.throwIfAborted()
        const source = sources.getPublic(id)
        if (!source) throw new ServiceError("invalid_input", "所选数据源不存在，请重新选择。", "ai_source_scope_changed")
        return { id, name: source.name, engine: source.engine }
    })
    for await (const result of describeSources(sources, labelSources(requested), signal)) {
        signal.throwIfAborted()
        const { source, schema } = result
        if (!schema) {
            if (result.denied) denied++
            warnings.push({ name: source.name, message: result.denied
                ? "无法访问，已跳过该来源，请核对数据源权限。" : "暂时无法读取结构，请检查连接。" })
            continue
        }
        const { id } = source
        let allowed
        try {
            allowed = buildAiMetadata(schema, schema.preferences, source.engine, source.id)
        } catch (error) {
            if (!(error instanceof ServiceError) || error.code !== "forbidden" || target || selectedIds.size < 2) throw error
            denied++
            warnings.push({ name: source.name, message: "权限与当前结构不匹配，已跳过该来源，请先核对数据源权限。" })
            continue
        }
        const access = validationAccess(schema.preferences.access, schema.tables)
        const { tables, relations } = target ? restrictTables(allowed, target, source.engine, access) : allowed
        const codes = schema.warnings.map(({ code }) => code).filter((code) =>
            ["details_unavailable", "keys_unavailable", "keys_incomplete", "keys_truncated", "tables_truncated", "columns_truncated"].includes(code),
        )
        if (isTruncated(codes)) warnings.push({ name: source.name, message: "结构读取不完整，可浏览已读取部分，暂不能用于生成。" })
        if (codes.includes("details_unavailable")) {
            warnings.push({ name: source.name, message: "主键、关系或数据库注释未能完整读取，空白处不代表不存在。" })
        } else if (codes.some((code) => code.startsWith("keys_"))) {
            warnings.push({ name: source.name, message: "主键或关联信息不完整，空白处不代表不存在。" })
        }
        const apiActions = !target && isApiEngine(source.engine) ? schema.apiActions?.filter(action => action.ai) : undefined
        if (!tables.length && !apiActions?.length) warnings.push({ name: source.name, message: "没有可供 AI 使用的表和字段，请检查所选范围。" })
        const validationTables = bindingTables(schema.tables, tables)
        const dictionaryFields = new Map<string, DictionaryInfo>()
        const sampleFields = new Set<string>()
        for (const t of schema.preferences.tables) {
            for (const c of t.columns) if (c.analysis) {
                if (c.analysis.sensitivity === "normal") sampleFields.add(JSON.stringify([t.name, c.name]))
                dictionaryFields.set(JSON.stringify([t.name, c.name]), {
                    count: 0, disabled: false, eligibility: dictionaryEligibility(c.analysis),
                })
            }
        }
        for (const d of schema.dictionaries ?? []) {
            const key = JSON.stringify([d.table, d.field])
            const prior = dictionaryFields.get(key)?.eligibility ?? "classify"
            // A populated, bound dictionary already passed both AI decisions.
            const eligibility = prior === "classify" && d.count ? "recommended" : prior
            dictionaryFields.set(key, { count: d.count, disabled: d.disabled, eligibility, reuse: d.reuse })
        }
        metadata.set(id, {
            dictionaryFields,
            sampleFields,
            validationTables,
            apiActions,
            access,
            id,
            name: source.name,
            engine: source.engine,
            metadataRevision: schema.preferences.revision,
            connectionStamp: result.connectionStamp,
            objectDependencies: objectDependencies(validationTables, allowed.relations),
            dialogueStamp: digest([schema.preferences, schema.tables, schema.warnings, schema.fileRevision, schema.apiActions]),
            fileRevision: schema.fileRevision,
            tables,
            relations,
            relationHash: digest([allowed.relations,
                validationTables.flatMap(t => t.columns.filter(c => c.enumValues).map(c => [t.name, c.name, c.enumValues]))]),
            primaryKeyTables: completeKeyTables(schema.tables, tables),
            warnings: codes.length || !schema.warnings.length ? codes : ["incomplete_metadata"],
        })
    }
    if (selectedIds.size && !metadata.size) {
        if (denied) throw new ServiceError("forbidden", denied === requested.length
            ? "所选数据源都无法按当前权限读取，请核对读取权限和接口授权。"
            : "部分数据源权限不足，其余来源暂时无法读取结构。请分别检查权限和连接。", "ai_sources_restricted")
        throw new ServiceError("unavailable", "无法读取所选数据源的结构，请检查连接后重试。")
    }
    signal.throwIfAborted()
    const scope = new GenerationScope(metadata, sources, warnings, catalog, target)
    scope.assertScopeCurrent()
    return scope
}

export class GenerationScope {
    // The scope belongs to one turn. Preflights can be nested in proposal validation.
    traceRead = <T>(_phase: "recheck" | "preflight", read: () => Promise<T>) => read()
    readonly bindings: ReadonlyMap<string, GenerationSource>
    readonly warnings: readonly string[]
    readonly modelWarnings: readonly string[]
    readonly target?: GenerationTarget
    readonly #metadata: ReadonlyMap<string, GenerationSource>
    readonly #sources: GenerationSources
    readonly #catalog: ReadActionCatalog
    readonly #actionGrants: ActionGrant[] = []
    readonly #sampleGrants: SampleGrant[] = []
    readonly #actions: ReadonlyMap<string, ReturnType<ReadActionCatalog["describe"]>>

    constructor(
        metadata: ReadonlyMap<string, GenerationSource>,
        sources: GenerationSources,
        warnings: readonly SourceWarning[],
        catalog: ReadActionCatalog,
        target?: GenerationTarget,
    ) {
        this.#metadata = metadata
        this.#catalog = catalog
        this.#actions = new Map([...metadata].map(([id, source]) => [id, catalog.describe(source)
            .filter((action) => !target || action.id === "schema.describe" || action.id === "data.query")]))
        for (const [sourceId, actions] of this.#actions) {
            for (const { id: operation } of actions) {
                if (operation === "schema.describe" || operation === "data.query" || operation === "data.relatedRows") continue
                const stamp = catalog.stamp(sourceId, operation)
                if (!stamp) throw aiFailure("ai_source_scope_changed")
                this.#actionGrants.push({ sourceId, operation, stamp })
            }
        }
        this.bindings = new Map([...metadata].filter(([id]) => this.supports(id, "data.query"))
            .map(([id, source]) => [id, { ...source, tables: source.validationTables }]))
        this.warnings = warnings.map(({ name, message }) => `「${name}」${message}`)
        this.modelWarnings = [...new Set(warnings.map(({ message }) => `部分数据源${message}`))]
        this.#sources = sources
        this.target = target
    }

    get canInspect() {
        return !!this.#sources.execute && [...this.bindings.values()].some(source => !isApiEngine(source.engine))
    }

    // Only advertise discovery when some visible field could receive a reference.
    // This is not a grant. FieldInspections still verifies the exact target at use.
    get hasInspectionFields() {
        if (!this.#sources.execute) return false
        for (const [id, source] of this.#metadata) {
            if (!this.bindings.has(id) || isApiEngine(source.engine) || isTruncated(source.warnings)) continue
            for (const table of source.tables) {
                if (this.target && (this.target.sourceId !== id || this.target.tableName !== table.name)) continue
                const granted = tablePolicy(source.access, table.name)?.columns.filter(c => c.allowAiValues)
                if (!granted?.length) continue
                const fields = new Set(granted.map(c => c.name))
                if (table.columns.some(c => fields.has(c.name))) return true
            }
        }
        return false
    }

    readonly #usedDictionaries = new Map<string, { target: InspectionTarget; snapshot: SourceDictionary }>()

    dictionaryInfo(id: string, table: string, field: string): DictionaryInfo | undefined {
        const source = this.bindings.get(id)
        if (!source || !this.#sources.readDictionary || !fieldPolicy(tablePolicy(source.access, table), field)?.allowAiValues ||
            !this.getDataset(id, table)?.columns.some(c => c.name === field)) return
        return this.#metadata.get(id)?.dictionaryFields.get(JSON.stringify([table, field])) ??
            { count: 0, disabled: false, eligibility: "classify" }
    }

    async dictionary(target: InspectionTarget, signal: AbortSignal) {
        if (!this.dictionaryInfo(target.id, target.table, target.field) || !this.#sources.readDictionary) return
        const key = JSON.stringify([target.id, target.table, target.field])
        this.assertScopeCurrent()
        const prior = this.#usedDictionaries.get(key)
        if (prior) return prior.snapshot
        const snapshot = await this.#sources.readDictionary(target, signal)
        this.#usedDictionaries.set(key, { target, snapshot })
        this.assertScopeCurrent()
        return snapshot
    }

    canExtendInspection({ id, table, field }: Pick<InspectionTarget, "id" | "table" | "field">) {
        const info = this.dictionaryInfo(id, table, field)
        return !!info && !info.disabled && info.eligibility !== "excluded" && this.#sources.canExtendInspection?.({ id, table, field }) === true
    }

    canSampleInspection({ id, table, field }: SampleGrant) {
        const source = this.bindings.get(id)
        return !!source && !isApiEngine(source.engine) && !!this.#sources.execute &&
            source.sampleFields.has(JSON.stringify([table, field])) &&
            !!fieldPolicy(tablePolicy(source.access, table), field)?.allowAiValues &&
            this.#sources.canSampleInspection?.({ id, table, field }) === true
    }

    async inspectScript(target: ScriptInspectionTarget, signal: AbortSignal, mode: ScriptInspectionMode) {
        if (!this.#sources.execute || !this.getDataset(target.id, target.table)) throw aiFailure("ai_source_scope_changed")
        this.assertScopeCurrent()
        const result = await inspectScriptField({
            describe: this.#sources.describe.bind(this.#sources), isScopeCurrent: this.#sources.isScopeCurrent.bind(this.#sources),
            execute: this.#sources.execute.bind(this.#sources), canSampleInspection: this.canSampleInspection.bind(this),
        }, target, signal, mode)
        const { id, table, field } = target
        if (result.status === "success") this.#sampleGrants.push({ id, table, field })
        this.assertScopeCurrent()
        return result
    }

    async inspect(target: InspectionTarget, signal: AbortSignal, mode: InspectionMode = "distinct", classification?: DictionaryClassification) {
        const source = this.bindings.get(target.id)
        if (!source || !this.#sources.execute || !this.getDataset(target.id, target.table)) throw aiFailure("ai_source_scope_changed")
        this.assertScopeCurrent()
        const result = await inspectField({
            describe: this.#sources.describe.bind(this.#sources), isScopeCurrent: this.#sources.isScopeCurrent.bind(this.#sources),
            execute: this.#sources.execute.bind(this.#sources), canExtendInspection: this.canExtendInspection.bind(this),
        }, target, signal, undefined, mode, classification)
        this.assertScopeCurrent()
        return result
    }

    supports(sourceId: string, operation: ReadAction["id"]) {
        return this.#actions.get(sourceId)?.some(({ id }) => id === operation) ?? false
    }

    actionBinding(reference: ActionReference, query: WorkspaceQuery) {
        const source = this.bindings.get(query.datasourceId)
        if (!source || !this.#actions.get(source.id)?.some(({ id, version }) => id === reference.operation && version === reference.version)) return
        return this.#catalog.bind(reference, query, source.tables, source.access)
    }

    assertScopeCurrent(): void {
        assertVersions(this.#sources, this.#metadata.values(), this.#catalog, this.#actionGrants)
        if (this.#sampleGrants.some(grant => !this.canSampleInspection(grant))) throw aiFailure("ai_source_scope_changed")
        for (const { target, snapshot } of this.#usedDictionaries.values()) {
            if (this.#sources.dictionaryCurrent?.(target, snapshot) === false) throw aiFailure("ai_source_scope_changed")
        }
    }

    // A repair ticket outlives the original turn. Retain only the revisions and fingerprint,
    // not a copy of every table's metadata or the source's private reserved-name set.
    deferredValidation() {
        const versions = Array.from(this.#metadata.values(), ({ id, metadataRevision, fileRevision }) => ({ id, metadataRevision, fileRevision }))
        const sources = this.#sources
        const catalog = this.#catalog
        const grants = this.#actionGrants
        const samples = this.#sampleGrants.slice()
        const target = this.target
        const fingerprint = this.fingerprint()
        const assertScopeCurrent = () => {
            assertVersions(sources, versions, catalog, grants)
            if (samples.some(grant => !sources.canSampleInspection?.(grant))) throw aiFailure("ai_source_scope_changed")
        }
        return {
            assertScopeCurrent,
            async assertStructureCurrent(signal: AbortSignal) {
                assertScopeCurrent()
                const latest = await prepareSources(sources, new Set(versions.map((entry) => entry.id)), signal, target, catalog)
                if (latest.fingerprint() !== fingerprint) throw aiFailure("ai_source_scope_changed")
            },
        }
    }

    sourceIds() {
        return [...this.#metadata.keys()]
    }

    // Persist source identities and digests only. A component view still
    // checks the full source revision, including changes outside the target.
    memoryStamp(ids: readonly string[]) {
        if (!ids.length) return
        const stamps = []
        for (const id of [...ids].sort()) {
            const source = this.#metadata.get(id)
            if (!source || isTruncated(source.warnings) || (!source.tables.length && !source.apiActions?.length)) return
            stamps.push([id, source.engine, source.connectionStamp, source.dialogueStamp])
        }
        return digest(stamps)
    }

    // A choice only identifies one object. Prior dialogue may contain facts
    // about other tables and may only cross scopes while access is unchanged.
    dialogueSubject(target: GenerationTarget) {
        const object = this.objectFingerprint(target)
        const source = this.#metadata.get(target.sourceId)!
        return digest([object, source.dialogueStamp, this.target?.componentQuery?.id, this.#actionGrants])
    }

    objectFingerprint(target: GenerationTarget) {
        const source = this.#metadata.get(target.sourceId)
        const table = source?.tables.find(({ name }) => name === target.tableName)
        if (!source || !table || (this.target && this.target.tableName !== target.tableName)) throw aiFailure("ai_source_scope_changed")
        // A catalogue choice names one object. Its dependencies must be identical whether
        // issued from a full directory or reopened through a restricted table selection.
        // Never use this narrower stamp in place of the full turn or execution checks.
        const { id, engine, connectionStamp, metadataRevision, fileRevision, warnings } = source
        const dependencies = source.objectDependencies.get(table.name)
        return digest({ id, engine, connection: connectionStamp ?? metadataRevision, fileRevision, table, dependencies, warnings })
    }

    fingerprint() {
        const hash = createHash("sha256")
        // Source selection is a set. Keep the catalog's presentation order independent of identity.
        for (const idKey of [...this.#metadata.keys()].sort()) {
            const source = this.#metadata.get(idKey)!
            const { id, engine, connectionStamp, metadataRevision, fileRevision, tables, relationHash, warnings } = source
            // The physical table can become unwritable without changing any model-visible columns.
            const blockedForms = source.primaryKeyTables.flatMap(table => table.recordWriteBlocked ? [table.name] : [])
            hash.update(JSON.stringify({ id, engine, connectionStamp, metadataRevision, fileRevision, tables, relationHash, warnings,
                blockedForms, apiActions: source.apiActions }))
        }
        hash.update(JSON.stringify([...this.#actionGrants].sort((a, b) =>
            a.sourceId.localeCompare(b.sourceId) || a.operation.localeCompare(b.operation))))
        return hash.digest("base64url")
    }

    // Public task reminders may survive a strict expansion of the catalog.
    // These stamps are never evidence, grants or a substitute for fingerprint().
    // For large catalogs keep exact-scope resumption only.
    taskScope() {
        if (this.target || this.warnings.length) return
        const stamps = this.#actionGrants.map(grant => digest(["action", grant]))
        for (const { id, engine, connectionStamp, fileRevision, tables, relations, apiActions, access } of this.#metadata.values()) {
            stamps.push(digest(["source", id, engine, connectionStamp, fileRevision, apiActions]))
            for (const relation of relations) stamps.push(digest(["relation", id, relation]))
            for (const { columns, description, ...table } of tables) {
                stamps.push(digest(["table", id, table]))
                if (description) stamps.push(digest(["description", id, table.name, description]))
                if (stamps.length + columns.length > maxTaskStamps) return
                for (const column of columns) stamps.push(digest(["field", id, table.name, column]))
            }
            for (const table of access?.tables ?? []) {
                for (const col of table.columns) if (col.allowAiValues) stamps.push(digest(["values", id, table.name, col.name]))
            }
        }
        if (stamps.length && stamps.length <= maxTaskStamps) return stamps
    }

    async assertStructureCurrent(signal: AbortSignal) {
        return this.traceRead("recheck", async () => {
            this.assertScopeCurrent()
            const latest = await prepareSources(this.#sources, new Set(this.#metadata.keys()), signal, this.target, this.#catalog)
            if (latest.fingerprint() !== this.fingerprint()) throw aiFailure("ai_source_scope_changed")
            this.assertScopeCurrent()
        })
    }

    getDataset(id: string, table: string) {
        if (this.target && this.target.tableName !== table) return undefined
        return makeDataset(this.#metadata.get(id), table)
    }

    toolSources() {
        return Array.from(this.#metadata.values()).filter(({ tables }) => tables.length).map((source) => ({
            id: source.id,
            engine: source.engine,
            actions: this.#actions.get(source.id),
            tables: source.tables.filter(({ name }) => !this.target || name === this.target.tableName)
                .map(({ name, kind, description }) => ({ name, kind, description })),
        }))
    }

    apiActions() {
        return Array.from(this.#metadata.values()).flatMap(({ id, apiActions }) =>
            apiActions?.map(action => ({ datasourceId: id, ...action })) ?? [])
    }

    scopeSummary() {
        const visible = Array.from(this.#metadata.values()).filter(({ tables, apiActions }) => tables.length || apiActions?.length)
        return visible.map(({ id, name, engine }) => ({ id, name, engine }))
    }

    async prepareRead(query: WorkspaceQuery, signal: AbortSignal, options?: ReadOptions, mode?: QueryResultMode) {
        signal.throwIfAborted()
        this.assertScopeCurrent()
        const source = this.bindings.get(query.datasourceId)
        if (!source || isApiEngine(source.engine) !== !!query.api) throw aiFailure("ai_source_scope_changed")
        await this.traceRead("preflight", () => waitForGeneration(async () => {
            if (query.api) return preflightApi(query, source.tables, source.access, signal, mode, options)
            if (!this.#sources.prepareRead) throw new ServiceError("unavailable", "该来源无法预检 SQL。")
            await this.#sources.prepareRead(query, signal, options, mode)
        }, signal))
        this.assertScopeCurrent()
    }
}

function makeDataset(source: GenerationSource | undefined, tableName: string): WorkspaceToolDataset | undefined {
    const table = source?.tables.find((item) => item.name === tableName)
    if (!source || !table) return undefined

    const primaryKey = table.columns
        .filter((column) => column.primaryKeyPosition)
        .sort((left, right) => (left.primaryKeyPosition ?? 0) - (right.primaryKeyPosition ?? 0))
        .map(({ name }) => name)
    const rowKey = getWorkspacePrimaryKey(table)
    const rowKeyType = rowKey && datasourceFieldType(rowKey.type, source.engine)
    return {
        ...table,
        engine: source.engine,
        primaryKey: primaryKey.length ? primaryKey : undefined,
        rowKeyField: rowKey && (rowKeyType === "integer" || rowKeyType === "text") ? rowKey.name : undefined,
        relations: source.relations.filter((relation) => relation.fromTable === tableName || relation.toTable === tableName),
        warnings: source.warnings,
    }
}
