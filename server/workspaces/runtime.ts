import { querySchema } from "../../src/shared/workspace-schema.js"
import type { WorkspaceDocument, WorkspaceQuery, WorkspaceRuntimeParams } from "../../src/shared/workspace-schema.js"
import type { QueryResultMode, QueryRow } from "../datasources/contracts.js"
import type { DatasourceService } from "../datasources/service.js"
import { ServiceError } from "../errors.js"
import { getControlFilters, invalidParams, parseFilterValue } from "./filter-values.js"
import {
    getFixedRowFilters,
    getWorkspaceComponentBinding,
    validateWorkspaceBindings,
    validateWorkspaceComponentBinding,
} from "./runtime-validation.js"
import type { WorkspaceBindingSource } from "./runtime-validation.js"

async function readBindingSource(sources: DatasourceService, id: string): Promise<WorkspaceBindingSource> {
    const source = sources.getPublic(id)
    if (!source) throw new ServiceError("not_found", "工作台的数据源不存在。")
    const schema = await sources.describe(id)
    const partial = schema.warnings.some((warning) => warning.code === "tables_truncated" || warning.code === "columns_truncated")
    return { engine: source.engine, tables: schema.tables, primaryKeyTables: partial ? [] : schema.tables }
}

export async function validateWorkspaceForSave(sources: DatasourceService, document: WorkspaceDocument): Promise<void> {
    if (document.version === 1) return
    const ids = [...new Set(document.queries.map((query) => query.datasourceId))]
    const metadata = new Map(await Promise.all(ids.map(async (id) => [id, await readBindingSource(sources, id)] as const)))
    validateWorkspaceBindings(document, (id) => metadata.get(id))
}

function executeBoundQuery(sources: DatasourceService, query: WorkspaceQuery, resultMode: QueryResultMode = "rows"): Promise<QueryRow[]> {
    const parsed = querySchema.safeParse(query)
    if (!parsed.success) invalidParams("固定条件和运行条件超出查询限制，请减少条件后重试。")
    return sources.execute(parsed.data, resultMode)
}

export async function executeWorkspaceComponent(
    sources: DatasourceService,
    document: WorkspaceDocument,
    componentId: string,
    params: WorkspaceRuntimeParams = {},
): Promise<QueryRow[]> {
    const binding = getWorkspaceComponentBinding(document, componentId)
    const { component, query, row } = binding
    const requestedControls = Object.entries(params.controls ?? {})
    if (row) {
        if (params.rowKey === undefined || requestedControls.length || params.orderBy || params.offset !== undefined) {
            invalidParams("行详情只接受所选记录的主键。")
        }
        const source = await readBindingSource(sources, query.datasourceId)
        const type = validateWorkspaceComponentBinding(binding, () => source)
        if (!type) throw new ServiceError("invalid_input", "行主键不可用。", "workspace_invalid_row_binding")
        const key = type === "text" && typeof params.rowKey === "string" ? params.rowKey : parseFilterValue(params.rowKey, type, source.engine)
        return executeBoundQuery(sources, {
            ...query,
            filters: [...getFixedRowFilters(query, row), { field: row.keyField, operator: "eq", value: key }],
            limit: 1,
            offset: 0,
        })
    }

    if (params.rowKey !== undefined) invalidParams("该组件未绑定行主键。")
    if (component.type !== "table" && component.type !== "count") {
        if (requestedControls.length || params.orderBy || params.offset !== undefined) invalidParams("该组件没有筛选、排序或分页参数。")
        return sources.execute(query)
    }
    if (component.type === "count" && (params.offset !== undefined || params.orderBy)) invalidParams("统计指标只接受绑定的筛选条件。")
    if (params.orderBy && !query.fields.includes(params.orderBy.field)) invalidParams("只能按当前表格的显示字段排序。")
    const filters = [...query.filters]
    if (requestedControls.length || (component.type === "count" && component.filters?.length)) {
        const controls = new Map(binding.controls?.map((control) => [control.id, control]))
        if (requestedControls.some(([id]) => !controls.has(id))) invalidParams("请求包含未绑定的筛选条件。")
        const source = await readBindingSource(sources, query.datasourceId)
        validateWorkspaceComponentBinding(binding, () => source)
        for (const [id, value] of requestedControls) {
            const control = controls.get(id)
            if (!control) invalidParams("请求包含未绑定的筛选条件。")
            filters.push(...getControlFilters(control, value, source.engine))
        }
    }
    if (component.type === "count") return executeBoundQuery(sources, { ...query, filters }, "count")
    return executeBoundQuery(sources, {
        ...query,
        filters,
        orderBy: params.orderBy ?? query.orderBy,
        offset: params.offset ?? query.offset,
    })
}
