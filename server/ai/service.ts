import { randomUUID } from "node:crypto"
import { AI_PROVIDER_PRESETS } from "../../src/shared/ai-settings.js"
import { workspaceDocumentSchema } from "../../src/shared/workspace-schema.js"
import type { WorkspaceDocument } from "../../src/shared/workspace-schema.js"
import { buildAiMetadata } from "../datasources/ai-metadata.js"
import type { DatasourceService } from "../datasources/service.js"
import { ServiceError } from "../errors.js"
import type { Storage } from "../storage.js"
import { getWorkspaceFieldType, getWorkspacePrimaryKey, validateWorkspaceBindings } from "../workspaces/runtime-validation.js"
import type { WorkspaceBindingSource } from "../workspaces/runtime-validation.js"
import { selectAiConfig } from "./config-store.js"
import type { AiConfig, GenerationInput } from "./contracts.js"
import { aiFailure, classifyAiFailure } from "./failure.js"
import { requestWorkspace, WORKSPACE_GENERATION_TIMEOUT_MS } from "./provider.js"
import type { WorkspaceDraftIssue, WorkspaceToolDataset, WorkspaceToolEvent } from "./tools/types.js"
import { createWorkspaceTools } from "./workspace-tools.js"

type FilterValue = WorkspaceDocument["queries"][number]["filters"][number]["value"]
type RedactedFilter = {
    value: FilterValue
    queryId: string
    datasourceId: string
    table: string
    field: string
    operator: WorkspaceDocument["queries"][number]["filters"][number]["operator"]
}
const FILTER_TOKEN_PREFIX = "__SHURIVA_FILTER_"
const TEMPLATE_VARIABLE = /^\{\{\s*[\p{L}_][\p{L}\p{N}_.-]*\s*\}\}$/u
const DRAFT_SCHEMA_PROPERTIES = new Set([
    "version", "title", "description", "queries", "components", "id", "datasourceId", "table", "fields",
    "filters", "field", "operator", "value", "orderBy", "direction", "limit", "offset", "type", "queryId",
    "controls", "label", "valueType", "rowFrom", "componentId", "keyField",
])
const BINDING_PROBLEM_PATHS: Record<string, readonly string[]> = {
    workspace_invalid_query: ["components", "queryId"],
    workspace_source_unavailable: ["queries", "datasourceId"],
    workspace_field_unavailable: ["queries", "fields"],
    workspace_invalid_filter_operand: ["queries", "filters", "value"],
    workspace_invalid_control_binding: ["components", "controls"],
    workspace_invalid_row_binding: ["components", "rowFrom"],
}

type WorkspaceDraftDiagnostic = Pick<WorkspaceDraftIssue, "code" | "path">

type GenerationSource = WorkspaceBindingSource & {
    id: string
    name: string
    metadataRevision: number
    relations: ReturnType<typeof buildAiMetadata>["relations"]
    warnings: readonly string[]
}

function redactFilters(document: WorkspaceDocument | undefined) {
    const values = new Map<string, RedactedFilter>()
    if (!document) return { current: null, values }
    const prefix = `${FILTER_TOKEN_PREFIX}${randomUUID()}_`

    const current: WorkspaceDocument = {
        ...document,
        queries: document.queries.map((query) => ({
            ...query,
            filters: query.filters.map((filter) => {
                const token = `${prefix}${values.size}__`
                values.set(token, {
                    value: filter.value,
                    queryId: query.id,
                    datasourceId: query.datasourceId,
                    table: query.table,
                    field: filter.field,
                    operator: filter.operator,
                })
                return { ...filter, value: token }
            }),
        })),
    }
    return { current, values }
}

function restoreFilters(document: WorkspaceDocument, values: Map<string, RedactedFilter>): WorkspaceDocument {
    const nonFilterValues = {
        ...document,
        queries: document.queries.map((query) => ({
            ...query,
            filters: query.filters.map((filter) => ({ ...filter, value: null })),
        })),
    }
    if (JSON.stringify(nonFilterValues).includes(FILTER_TOKEN_PREFIX)) throw new Error("Invalid redacted value")

    const used = new Set<string>()
    return {
        ...document,
        queries: document.queries.map((query) => ({
            ...query,
            filters: query.filters.map((filter) => {
                if (typeof filter.value !== "string" || !filter.value.includes(FILTER_TOKEN_PREFIX)) return filter
                const original = values.get(filter.value)
                // A model must not carry a hidden value to a different query, source,
                // table or field by moving its placeholder in the returned document.
                if (
                    !original ||
                    original.queryId !== query.id ||
                    original.datasourceId !== query.datasourceId ||
                    original.table !== query.table ||
                    original.field !== filter.field ||
                    original.operator !== filter.operator ||
                    used.has(filter.value)
                ) {
                    throw new Error("Invalid redacted value")
                }
                used.add(filter.value)
                return { ...filter, value: original.value }
            }),
        })),
    }
}

function validatesWithTools(config: AiConfig): boolean {
    const preset = AI_PROVIDER_PRESETS.openai
    return (
        config.provider === "openai" &&
        config.baseUrl.replace(/\/+$/, "") === preset.baseUrl &&
        preset.models.some((model) => model === config.model)
    )
}

async function waitForGeneration<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted()
    let abort!: () => void
    const interrupted = new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener("abort", abort, { once: true })
    })
    try {
        const work = Promise.resolve().then(() => {
            signal.throwIfAborted()
            return start()
        })
        const result = await Promise.race([work, interrupted])
        signal.throwIfAborted()
        return result
    } finally {
        signal.removeEventListener("abort", abort)
    }
}

async function prepareSources(sources: DatasourceService, selectedIds: ReadonlySet<string>, signal: AbortSignal) {
    const metadata = new Map<string, GenerationSource>()
    for (const id of selectedIds) {
        signal.throwIfAborted()
        const source = sources.getPublic(id)
        if (!source) throw new ServiceError("invalid_input", "所选数据源不存在，请重新选择。")
        let schema
        try {
            schema = await waitForGeneration(() => sources.describe(id), signal)
        } catch (error) {
            if (signal.aborted) throw classifyAiFailure(error, signal)
            throw new ServiceError("unavailable", "无法读取所选数据源的结构，请检查连接后重试。")
        }
        if (schema.warnings.some((warning) => warning.code === "tables_truncated" || warning.code === "columns_truncated")) {
            throw new ServiceError("invalid_input", "数据源结构过多，读取不完整，暂时无法安全生成工作台。")
        }
        const context = buildAiMetadata(schema, schema.preferences)
        if (!context.tables.length) throw new ServiceError("invalid_input", "数据源没有可供 AI 使用的表和字段，请在数据源结构中调整范围。")
        const fullTables = new Map(schema.tables.map((table) => [table.name, table]))
        const tables = context.tables.map((table) => {
            const fullKeys = fullTables.get(table.name)?.columns.filter((column) => column.primaryKeyPosition) ?? []
            const visibleKeys = table.columns.filter((column) => column.primaryKeyPosition)
            if (fullKeys.length === visibleKeys.length) return table
            return {
                ...table,
                columns: table.columns.map(({ primaryKeyPosition: _position, ...column }) => column),
            }
        })
        metadata.set(id, {
            id,
            name: source.name,
            engine: source.engine,
            metadataRevision: schema.preferences.revision,
            tables,
            relations: context.relations,
            primaryKeyTables: schema.tables,
            warnings: schema.warnings
                .map(({ code }) => code)
                .filter((code) => code === "details_unavailable" || code === "keys_unavailable" || code === "keys_truncated"),
        })
    }
    return metadata
}

function createSourceScopeGuard(storage: Storage, metadata: ReadonlyMap<string, GenerationSource>): () => void {
    const revision = storage.db.prepare<[string], { value: number }>(
        `SELECT COALESCE(metadata.revision, 0) AS value
         FROM datasources
         LEFT JOIN datasource_metadata AS metadata ON metadata.datasource_id = datasources.id
         WHERE datasources.id = ?`,
    )
    return () => {
        for (const source of metadata.values()) {
            if (revision.get(source.id)?.value !== source.metadataRevision) throw aiFailure("ai_source_scope_changed")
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
    const fullTable = source.primaryKeyTables.find((item) => item.name === tableName)
    const rowKey = fullTable && getWorkspacePrimaryKey(fullTable)
    const rowKeyType = rowKey && getWorkspaceFieldType(rowKey.type, source.engine)
    return {
        ...table,
        engine: source.engine,
        primaryKey: primaryKey.length ? primaryKey : undefined,
        rowKeyField: rowKey && primaryKey.includes(rowKey.name) && (rowKeyType === "integer" || rowKeyType === "text")
            ? rowKey.name
            : undefined,
        relations: source.relations.filter((relation) => relation.fromTable === tableName || relation.toTable === tableName),
        warnings: source.warnings,
    }
}

function checkDraft(
    candidate: unknown,
    redacted: ReturnType<typeof redactFilters>,
    getSource: (id: string) => WorkspaceBindingSource | undefined,
): { document: WorkspaceDocument } | { issues: WorkspaceDraftIssue[] } {
    const parsed = workspaceDocumentSchema.safeParse(candidate)
    if (!parsed.success) {
        return {
            issues: parsed.error.issues.slice(0, 10).map((issue) => ({
                code: "invalid_document",
                path: issue.path.filter((part): part is string | number => typeof part !== "symbol"),
                message: "检查该位置的属性、值类型及引用。",
            })),
        }
    }
    let document
    try {
        document = restoreFilters(parsed.data, redacted.values)
    } catch {
        return { issues: [{ code: "invalid_filter", path: ["queries"], message: "请保留原筛选占位符与其查询、字段和运算的绑定。" }] }
    }
    try {
        validateWorkspaceBindings(document, getSource)
    } catch (error) {
        const message = error instanceof ServiceError ? error.message : "检查查询、组件和数据字段的绑定。"
        const reason = error instanceof ServiceError && error.reason
        const path = reason && Object.hasOwn(BINDING_PROBLEM_PATHS, reason) ? BINDING_PROBLEM_PATHS[reason]! : []
        return { issues: [{ code: "invalid_binding", path, message }] }
    }
    const issues = checkGeneratedFilters(parsed.data, redacted.current, getSource)
    if (issues.length) return { issues }
    return { document }
}

function checkGeneratedFilters(
    candidate: WorkspaceDocument,
    current: WorkspaceDocument | null,
    getSource: (id: string) => WorkspaceBindingSource | undefined,
): WorkspaceDraftIssue[] {
    const issues: WorkspaceDraftIssue[] = []
    for (const [queryIndex, query] of candidate.queries.entries()) {
        const source = getSource(query.datasourceId)
        const table = source?.tables.find(({ name }) => name === query.table)
        for (const [filterIndex, filter] of query.filters.entries()) {
            // Check the raw candidate so a valid protected value can still be restored.
            if (typeof filter.value !== "string" || !TEMPLATE_VARIABLE.test(filter.value.trim())) continue
            const column = table?.columns.find(({ name }) => name === filter.field)
            const type = column && source && getWorkspaceFieldType(column.type, source.engine)
            if (!type || type === "text") continue
            issues.push({
                code: "invalid_filter",
                path: ["queries", queryIndex, "filters", filterIndex, "value"],
                message: "固定筛选必须使用具体值。用户填写的条件应配置为筛选控件。",
            })
        }
    }
    if (candidate.version !== 2) return issues.slice(0, 10)

    for (const [index, component] of candidate.components.entries()) {
        if (component.type !== "table" || !component.controls?.some(({ operator }) => operator === "range")) continue
        const previous = current?.version === 2 && current.components.find(({ id }) => id === component.id)
        const previousQuery = previous && previous.type === "table" && current?.queries.find(({ id }) => id === previous.queryId)
        const query = candidate.queries.find(({ id }) => id === component.queryId)
        const sameBinding = query && previousQuery && query.datasourceId === previousQuery.datasourceId && query.table === previousQuery.table
        const previousControls = sameBinding && previous && previous.type === "table" ? previous.controls ?? [] : []
        const rangeCounts = new Map<string, number>()
        for (const [controlIndex, control] of component.controls.entries()) {
            if (control.operator !== "range") continue
            const count = (rangeCounts.get(control.field) ?? 0) + 1
            rangeCounts.set(control.field, count)
            const previousCount = previousControls.filter(({ field, operator }) => field === control.field && operator === "range").length
            if (count <= Math.max(1, previousCount)) continue
            issues.push({
                code: "invalid_binding",
                path: ["components", index, "controls", controlIndex],
                message: "同一字段的范围控件已包含起始值和结束值，请合并为一个控件。",
            })
        }
    }
    return issues.slice(0, 10)
}

export async function generateWorkspace(
    storage: Storage,
    sources: DatasourceService,
    input: GenerationInput,
    options: {
        config?: AiConfig
        request?: typeof requestWorkspace
        signal?: AbortSignal
        onToolEvent?: (event: WorkspaceToolEvent) => void
        onDraftRejected?: (diagnostics: readonly WorkspaceDraftDiagnostic[]) => void
    } = {},
): Promise<WorkspaceDocument> {
    const deadline = AbortSignal.timeout(WORKSPACE_GENERATION_TIMEOUT_MS)
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
    const config = options.config ?? selectAiConfig(storage, input.aiModel)
    const selectedIds = new Set(input.datasourceIds)
    if (input.current?.queries.some((query) => !selectedIds.has(query.datasourceId))) {
        throw new ServiceError("invalid_input", "请选择当前工作台使用的全部数据源后重试。")
    }

    try {
        const metadata = await prepareSources(sources, selectedIds, signal)
        const assertScopeCurrent = createSourceScopeGuard(storage, metadata)
        const getSource = (id: string) => metadata.get(id)
        if (input.current) {
            try {
                validateWorkspaceBindings(input.current, getSource)
            } catch {
                throw new ServiceError("invalid_input", "当前工作台使用了未提供给 AI 的表或字段，或包含无效的数据绑定。")
            }
        }

        const redacted = redactFilters(input.current)
        const validate = (draft: unknown) => checkDraft(draft, redacted, getSource)
        const toolRuntime =
            !options.request && validatesWithTools(config)
                ? createWorkspaceTools({
                      sources: [...metadata.values()].map(({ id, tables }) => ({
                          id,
                          tables: tables.map(({ name, kind, description }) => ({ name, kind, description })),
                      })),
                      getDataset: (sourceId, tableName) => makeDataset(getSource(sourceId), tableName),
                      validate: (draft) => {
                          const check = validate(draft)
                          return "issues" in check ? check.issues : []
                      },
                      signal,
                      onEvent: options.onToolEvent,
                  })
                : undefined
        const context = {
            instruction: input.instruction,
            sources: [...metadata.values()].map(({ id, name, engine, tables, relations }) =>
                toolRuntime ? { id, name, engine } : { id, name, tables, relations },
            ),
            current: redacted.current,
        }
        const response = await waitForGeneration(
            () => {
                if (options.request) {
                    assertScopeCurrent()
                    return options.request(config, context)
                }
                return requestWorkspace(config, context, undefined, {
                    signal,
                    interactiveDraft: true,
                    toolRuntime,
                    beforeSend: assertScopeCurrent,
                })
            },
            signal,
        )
        assertScopeCurrent()
        const checked = validate(response)
        signal.throwIfAborted()
        if ("issues" in checked) {
            const diagnostics = checked.issues.map(({ code, path }) => ({
                code,
                path: path.map((part) => typeof part === "number" || DRAFT_SCHEMA_PROPERTIES.has(part) ? part : "*"),
            }))
            try {
                options.onDraftRejected?.(diagnostics)
            } catch {
                // Diagnostics must not change the API failure.
            }
            throw aiFailure("ai_invalid_workspace")
        }
        return checked.document
    } catch (error) {
        if (signal.aborted) throw classifyAiFailure(error, signal)
        if (error instanceof ServiceError) throw error
        throw aiFailure("ai_invalid_workspace")
    }
}
