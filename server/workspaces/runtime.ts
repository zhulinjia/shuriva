import { querySchema } from "../../shared/schemas/workspace.js"
import type { WorkspaceDocument, WorkspaceQuery, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import type { QueryExecutionOptions, QueryResultMode, QueryRow } from "../datasources/contracts.js"
import type { DatasourceService, FileBindingRevisions } from "../datasources/service.js"
import { ServiceError } from "../errors.js"
import { getControlFilters, invalidParams, parseFilterValue } from "./filter-values.js"
import {
    getFixedRowFilters,
    getWorkspaceComponentBinding,
    validateWorkspaceBindings,
    validateWorkspaceComponentBinding,
} from "./runtime-validation.js"

export type WorkspaceSources = Pick<DatasourceService, "getPublic" | "describe" | "execute">

async function readBindingSource(sources: WorkspaceSources, id: string, signal?: AbortSignal) {
    const source = sources.getPublic(id)
    if (!source) throw new ServiceError("invalid_input", "工作台的数据源不存在。")
    const schema = await sources.describe(id, signal)
    const partial = schema.warnings.some((warning) => warning.code === "tables_truncated" || warning.code === "columns_truncated")
    return {
        prepared: { id, schema },
        engine: source.engine,
        tables: schema.tables,
        primaryKeyTables: partial ? [] : schema.tables,
        relations: schema.preferences.relations,
        fileRevision: schema.fileRevision,
        metadataRevision: schema.preferences.revision,
    }
}

export async function validateWorkspaceForSave(
    sources: WorkspaceSources,
    document: WorkspaceDocument,
    previous?: WorkspaceDocument,
): Promise<{ datasourceIds: string[]; fileRevisions: FileBindingRevisions }> {
    const datasourceIds = [...new Set(document.queries.map((query) => query.datasourceId))]
    const metadata = new Map(await Promise.all(datasourceIds.map(async (id) => [id, await readBindingSource(sources, id)] as const)))
    const previousQueries = previous && new Map(previous.queries.map((query) => [query.id, query]))
    validateWorkspaceBindings(document, metadata, previousQueries)
    const fileRevisions = new Map(
        [...metadata].flatMap(([id, source]) =>
            source.fileRevision === undefined ? [] : [[id, { snapshot: source.fileRevision, metadata: source.metadataRevision }] as const],
        ),
    )
    return { datasourceIds, fileRevisions }
}

function executeBoundQuery(
    sources: WorkspaceSources,
    query: WorkspaceQuery,
    resultMode: QueryResultMode,
    options: Parameters<WorkspaceSources["execute"]>[2],
): Promise<QueryRow[]> {
    const parsed = querySchema.safeParse(query)
    if (!parsed.success) invalidParams("固定条件和运行条件超出查询限制，请减少条件后重试。")
    return sources.execute(parsed.data, resultMode, options)
}

export async function executeWorkspaceComponent(
    sources: WorkspaceSources,
    document: WorkspaceDocument,
    componentId: string,
    params: WorkspaceRuntimeParams = {},
    options: QueryExecutionOptions = {},
): Promise<QueryRow[]> {
    const binding = getWorkspaceComponentBinding(document, componentId)
    const { component, query, row } = binding
    const requestedControls = Object.entries(params.controls ?? {})
    if (params.search && (document.version !== 1 || component.type !== "table" || !query.fields.includes(params.search.field)))
        invalidParams("旧版表格只能搜索已显示字段。")
    if (row) {
        if (params.rowKey === undefined || requestedControls.length || params.orderBy || params.offset !== undefined) {
            invalidParams("行详情只接受所选记录的主键。")
        }
        const source = await readBindingSource(sources, query.datasourceId, options.signal)
        const type = validateWorkspaceComponentBinding(binding, new Map([[query.datasourceId, source]]))
        if (!type) throw new ServiceError("invalid_input", "行主键不可用。", "workspace_invalid_row_binding")
        const key = type === "text" && typeof params.rowKey === "string" ? params.rowKey : parseFilterValue(params.rowKey, type, source.engine)
        return executeBoundQuery(sources, {
            ...query,
            filters: getFixedRowFilters(query, row),
            limit: 1,
            offset: 0,
        }, "rows", { signal: options.signal, prepared: source.prepared, rowIdentity: { field: row.keyField, value: key } })
    }

    if (params.rowKey !== undefined) invalidParams("该组件未绑定行主键。")
    if (component.type !== "table" && component.type !== "count") {
        if (requestedControls.length || params.orderBy || params.offset !== undefined) invalidParams("该组件没有筛选、排序或分页参数。")
        return sources.execute(query, "rows", { signal: options.signal })
    }
    if (component.type === "count" && (params.offset !== undefined || params.orderBy)) invalidParams("统计指标只接受绑定的筛选条件。")
    if (params.orderBy && !query.fields.includes(params.orderBy.field)) invalidParams("只能按当前表格的显示字段排序。")
    const filters = [...query.filters]
    if (params.search) filters.push({ ...params.search, operator: "contains" })
    let prepared
    if (requestedControls.length || (component.type === "count" && component.filters?.length)) {
        const controls = new Map(binding.controls?.map((control) => [control.id, control]))
        if (requestedControls.some(([id]) => !controls.has(id))) invalidParams("请求包含未绑定的筛选条件。")
        const source = await readBindingSource(sources, query.datasourceId, options.signal)
        prepared = source.prepared
        validateWorkspaceComponentBinding(binding, new Map([[query.datasourceId, source]]))
        for (const [id, value] of requestedControls) {
            const control = controls.get(id)
            if (!control) invalidParams("请求包含未绑定的筛选条件。")
            filters.push(...getControlFilters(control, value, source.engine))
        }
    }
    if (component.type === "count") return executeBoundQuery(sources, { ...query, filters }, "count", { signal: options.signal, prepared })
    return executeBoundQuery(sources, {
        ...query,
        filters,
        orderBy: params.orderBy ?? query.orderBy,
        offset: params.offset ?? query.offset,
    }, "rows", { ...options, prepared })
}
