import { getWorkspacePrimaryKey } from "../../shared/datasource-metadata.js"
import type { ActionReference } from "../../shared/schemas/action-binding.js"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import { validationAccess } from "../datasources/access-policy.js"
import { ReadActionCatalog, type ReadAction } from "../actions/read-catalog.js"
import { labelSources } from "../../shared/datasource-labels.js"
import { createHash } from "node:crypto"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import type { BusinessRule, BusinessRuleProposal } from "../../shared/schemas/source-semantics.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { aiTableGuards, bindingTables, buildAiMetadata, completeKeyTables } from "../datasources/ai-metadata.js"
import { metricBinding } from "../datasources/business-metric.js"
import type { DatasourceService } from "../datasources/service.js"
import { ServiceError } from "../errors.js"
import { datasourceFieldType } from "../datasources/field-capabilities.js"
import { resolveQueryTable } from "../datasources/query.js"
import { type WorkspaceBindingSource } from "../workspaces/runtime-validation.js"
import { aiFailure, waitForGeneration } from "./failure.js"
import type { WorkspaceToolDataset } from "./tools/types.js"

export type GenerationSources = Pick<DatasourceService, "getPublic" | "describe" | "isScopeCurrent">
export type GenerationTarget = { sourceId: string; tableName: string; lookup?: WorkspaceQuery["lookup"]; sqlKey?: string }
type SourceWarning = { name: string; message: string }
type ActionGrant = { sourceId: string; operation: ActionReference["operation"]; stamp: string }
type SourceVersion = Pick<GenerationSource, "id" | "metadataRevision" | "fileRevision">

function assertVersions(sources: GenerationSources, versions: Iterable<SourceVersion>, catalog: ReadActionCatalog, grants: ActionGrant[]) {
    for (const { sourceId, operation, stamp } of grants) {
        if (catalog.stamp(sourceId, operation) !== stamp) throw aiFailure("ai_source_scope_changed")
    }
    for (const { id, metadataRevision, fileRevision } of versions) {
        if (!sources.isScopeCurrent(id, metadataRevision, fileRevision)) throw aiFailure("ai_source_scope_changed")
    }
}

type GenerationSource = Omit<WorkspaceBindingSource, "relations"> & {
    validationTables: WorkspaceBindingSource["tables"]
    apiActions?: DatasourceSchema["apiActions"]
    id: string
    name: string
    metadataRevision: number
    ruleTargets: Map<string, string>
    dialogueRules: ReturnType<typeof dialogueRules>
    fileRevision?: number
    relations: ReturnType<typeof buildAiMetadata>["relations"]
    relationHash: string
    warnings: readonly string[]
}

function restrictTables(metadata: ReturnType<typeof buildAiMetadata>, target: GenerationTarget) {
    const base = metadata.tables.find(({ name }) => name === target.tableName)
    if (!base) throw aiFailure("ai_source_scope_changed")
    const lookup = target.lookup
    if (!lookup) return { tables: [base], relations: [] }
    const relation = metadata.relations.find(({ id, fromTable }) => id === lookup.relationId && fromTable === target.tableName)
    const other = metadata.tables.find(({ name }) => name === relation?.toTable)
    if (!relation || !other) throw aiFailure("ai_source_scope_changed")

    // Keep the mapped key for binding validation, without granting access to the lookup table in the tool directory.
    const fields = new Set(lookup.fields.map(({ field }) => field))
    for (const mapping of relation.mappings) if (mapping.to) fields.add(mapping.to)
    const columns = other.columns.filter(({ name }) => fields.has(name))
    const tables = base === other ? [base] : [base, { name: other.name, kind: other.kind, columns }]
    return { tables, relations: [relation] }
}

function isTruncated(warnings: readonly string[]) {
    return warnings.includes("tables_truncated") || warnings.includes("columns_truncated")
}

function digest(value: unknown) {
    return createHash("sha256").update(JSON.stringify(value)).digest("base64url")
}

function ruleContent(table: string, rule: BusinessRule | BusinessRuleProposal) {
    const { field, label, fingerprint, description, unit, aliases, dictionary, timeZone } = rule
    return digest([table, field, label, fingerprint, description, unit, aliases, dictionary, timeZone])
}

// Only a single confirmed append can bridge two revisions for public conversation.
// All physical metadata, access policy (including row scope) and prior rules must
// still match. Only hashes of the private metadata survive preparation.
function dialogueRules(schema: DatasourceSchema, tables: WorkspaceBindingSource["tables"]) {
    const { revision, semantics = [], ...settings } = schema.preferences
    const base = digest([settings, schema.tables, schema.warnings, schema.fileRevision, schema.apiActions])
    const last = semantics.at(-1)
    const table = last && tables.find(t => t.name === last.table)
    const current = last?.field ? table?.columns.find(c => c.name === last.field)?.businessRules : table?.businessRules
    const prior = last?.status === "confirmed" && !last.metric && !last.displayScale && current?.some(rule => rule.label === last.label) ? {
        before: digest([base, revision, semantics.slice(0, -1)]), content: ruleContent(last.table, last),
        table: last.table, field: last.field, label: last.label,
    } : undefined
    return { next: digest([base, revision + 1, semantics]), prior }
}

export function savedSqlKey(query: WorkspaceQuery) {
    return digest([query.datasourceId, query.id, query.table, query.sql])
}

// Keep the AI-authorized dependencies server-side. Only the original SQL may resolve against them.
function savedSqlResolver(sqlKey: string, allowed: ReturnType<typeof buildAiMetadata>,
    engine: WorkspaceBindingSource["engine"], access: WorkspaceBindingSource["access"]) {
    return (query: WorkspaceQuery) => {
        if (savedSqlKey(query) !== sqlKey) throw aiFailure("ai_source_scope_changed")
        return resolveQueryTable(query, allowed.tables, engine, allowed.relations, undefined, "", access)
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
    const requested = Array.from(target ? [target.sourceId] : selectedIds, (id) => {
        signal.throwIfAborted()
        const source = sources.getPublic(id)
        if (!source) throw new ServiceError("invalid_input", "所选数据源不存在，请重新选择。", "ai_source_scope_changed")
        return { id, name: source.name, engine: source.engine }
    })
    for (const source of labelSources(requested)) {
        signal.throwIfAborted()
        const { id } = source
        let schema: DatasourceSchema
        try {
            schema = await waitForGeneration(() => sources.describe(id, signal), signal)
        } catch (error) {
            if (signal.aborted || (error instanceof ServiceError && error.code !== "unavailable")) throw error
            warnings.push({ name: source.name, message: "暂时无法读取结构，请检查连接。" })
            continue
        }
        let allowed
        try {
            allowed = buildAiMetadata(schema, schema.preferences, source.engine, source.id)
        } catch (error) {
            if (!(error instanceof ServiceError) || error.code !== "forbidden" || target || selectedIds.size < 2) throw error
            warnings.push({ name: source.name, message: "权限与当前结构不匹配，已跳过该来源，请先核对数据源权限。" })
            continue
        }
        const { tables, relations } = target ? restrictTables(allowed, target) : allowed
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
        const access = validationAccess(schema.preferences.access, schema.tables, source.engine)
        const validationTables = bindingTables(schema.tables, tables)
        metadata.set(id, {
            validationTables,
            apiActions,
            validateMetric: metricBinding(schema, schema.preferences, source.engine),
            ...aiTableGuards(schema.tables, tables),
            access,
            resolveSavedSql: target?.sqlKey ? savedSqlResolver(target.sqlKey, allowed, source.engine, access) : undefined,
            id,
            name: source.name,
            engine: source.engine,
            metadataRevision: schema.preferences.revision,
            dialogueRules: dialogueRules(schema, tables),
            fileRevision: schema.fileRevision,
            tables,
            relations,
            relationHash: digest([target?.sqlKey ? allowed : allowed.relations,
                validationTables.flatMap(t => t.columns.filter(c => c.enumValues).map(c => [t.name, c.name, c.enumValues]))]),
            primaryKeyTables: completeKeyTables(schema.tables, tables),
            warnings: codes.length || !schema.warnings.length ? codes : ["incomplete_metadata"],
        })
    }
    if (selectedIds.size && !metadata.size) {
        throw new ServiceError("unavailable", "无法读取所选数据源的结构，请检查连接后重试。")
    }
    const scope = new GenerationScope(metadata, sources, warnings, catalog, target)
    scope.assertScopeCurrent()
    return scope
}

export class GenerationScope {
    readonly bindings: ReadonlyMap<string, GenerationSource>
    readonly warnings: readonly string[]
    readonly modelWarnings: readonly string[]
    readonly target?: GenerationTarget
    readonly #metadata: ReadonlyMap<string, GenerationSource>
    readonly #sources: GenerationSources
    readonly #catalog: ReadActionCatalog
    readonly #actionGrants: ActionGrant[] = []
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
    }

    // A repair ticket outlives the original turn. Retain only the revisions and fingerprint,
    // not a copy of every table's metadata or the source's private reserved-name set.
    deferredValidation() {
        const versions = Array.from(this.#metadata.values(), ({ id, metadataRevision, fileRevision }) => ({ id, metadataRevision, fileRevision }))
        const sources = this.#sources
        const catalog = this.#catalog
        const grants = this.#actionGrants
        const target = this.target
        const fingerprint = this.fingerprint()
        const assertScopeCurrent = () => assertVersions(sources, versions, catalog, grants)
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

    objectFingerprint(target: GenerationTarget) {
        const source = this.#metadata.get(target.sourceId)
        const table = source?.tables.find(({ name }) => name === target.tableName)
        if (!source || !table || (this.target && this.target.tableName !== target.tableName)) throw aiFailure("ai_source_scope_changed")
        const { id, engine, metadataRevision, fileRevision, relationHash, warnings } = source
        return digest({ id, engine, metadataRevision, fileRevision, relationHash, table, warnings })
    }

    fingerprint() {
        const hash = createHash("sha256")
        for (const source of this.#metadata.values()) {
            const { id, engine, metadataRevision, fileRevision, tables, relationHash, warnings } = source
            hash.update(JSON.stringify({ id, engine, metadataRevision, fileRevision, tables, relationHash, warnings, apiActions: source.apiActions }))
        }
        hash.update(JSON.stringify(this.#actionGrants))
        return hash.digest("base64url")
    }

    // Never use this comparison for evidence, interactive references or execution.
    dialogueRule(sourceId: string, proposal?: BusinessRuleProposal) {
        const source = this.#metadata.get(sourceId)
        if (!source) return
        const change = proposal ? {
            before: source.dialogueRules.next, content: ruleContent(proposal.tableName, proposal),
            table: proposal.tableName, field: proposal.field, label: proposal.label,
        } : source.dialogueRules.prior
        if (!change) return
        const { table, field, label } = change
        if (!this.getDataset(sourceId, table)) return
        const sources = [...this.#metadata.values()].map(item => [item.id, item.engine, item.name,
            item.id === sourceId ? change.before : item.dialogueRules.next])
        const stamp = digest([this.target, this.#actionGrants, sources, sourceId, change.content])
        return { stamp, table, field, label }
    }

    async assertStructureCurrent(signal: AbortSignal) {
        this.assertScopeCurrent()
        const latest = await prepareSources(this.#sources, new Set(this.#metadata.keys()), signal, this.target, this.#catalog)
        if (latest.fingerprint() !== this.fingerprint()) throw aiFailure("ai_source_scope_changed")
    }

    getDataset(id: string, table: string) {
        if (this.target && this.target.tableName !== table) return undefined
        return makeDataset(this.#metadata.get(id), table)
    }

    toolSources() {
        return Array.from(this.#metadata.values()).filter(({ tables }) => tables.length).map((source) => ({
            id: source.id,
            actions: this.#actions.get(source.id),
            tables: source.tables.filter(({ name }) => !this.target || name === this.target.tableName)
                .map(({ name, kind, description }) => ({ name, kind, description })),
        }))
    }

    apiActions() {
        return Array.from(this.#metadata.values()).flatMap(({ id, apiActions }) =>
            apiActions?.map(action => ({ datasourceId: id, ...action })) ?? [])
    }

    ruleOrigin(id: string, table: string) {
        const source = this.#metadata.get(id)
        const fingerprint = source?.ruleTargets.get(table)
        if (!source || !fingerprint || !this.getDataset(id, table)) throw aiFailure("ai_source_scope_changed")
        return { sourceName: source.name, sourceRevision: source.metadataRevision, fileRevision: source.fileRevision, fingerprint }
    }

    scopeSummary() {
        const visible = Array.from(this.#metadata.values()).filter(({ tables, apiActions }) => tables.length || apiActions?.length)
        return visible.map(({ id, name, engine }) => ({ id, name, engine }))
    }

    targetSource(id: string, table: string, lookup?: WorkspaceQuery["lookup"]) {
        const source = this.#metadata.get(id)
        if (!source || !this.getDataset(id, table)) throw aiFailure("ai_source_scope_changed")
        const relation = lookup && source.relations.find((item) => item.id === lookup.relationId && item.fromTable === table)
        const target = relation && source.tables.find((item) => item.name === relation.toTable)
        const fields = new Set(lookup?.fields.map((item) => item.field))
        return {
            id,
            tables: source.tables.filter((item) => item.name === table),
            ...(target && relation && { lookupTarget: {
                name: target.name,
                relationId: relation.id,
                mappings: relation.mappings,
                columns: target.columns.filter((column) => fields.has(column.name)),
            } }),
        }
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
        rowKeyField: rowKey && rowKey.capabilities?.filter !== false && (rowKeyType === "integer" || rowKeyType === "text") ? rowKey.name : undefined,
        relations: source.relations.filter((relation) => relation.fromTable === tableName || relation.toTable === tableName),
        warnings: source.warnings,
    }
}
