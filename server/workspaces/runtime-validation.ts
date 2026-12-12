import type { DatasourceColumn, DatasourceTable } from "../../shared/schemas/datasource-metadata.js"
import { datasourceFieldType } from "../datasources/field-capabilities.js"
import { supportsWorkspaceControl } from "../../shared/workspace-controls.js"
import { WORKSPACE_QUERY_FILTER_LIMIT } from "../../shared/schemas/workspace.js"
import type { WorkspaceControl, WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { FileLookupRelation } from "../datasources/query.js"
import { validateFilterOperands, resolveQueryTable } from "../datasources/query.js"
import { ServiceError } from "../errors.js"
import { parseFilterValue } from "./filter-values.js"

export type WorkspaceBindingSource = {
    engine: DatasourceEngine
    tables: readonly DatasourceTable[]
    primaryKeyTables: readonly DatasourceTable[]
    relations?: readonly FileLookupRelation[]
}

type DataComponent = Exclude<WorkspaceDocument["components"][number], { type: "placeholder" }>
export type WorkspaceBindingSources = ReadonlyMap<string, WorkspaceBindingSource>
type RowBinding = { keyField: string; tableQuery: WorkspaceQuery }
type ComponentBinding = {
    component: DataComponent
    query: WorkspaceQuery
    controls?: WorkspaceControl[]
    row?: RowBinding
}

export function getWorkspacePrimaryKey(table: DatasourceTable): DatasourceColumn | undefined {
    if (table.kind === "view") return undefined
    const keys = table.columns.filter((column) => column.primaryKeyPosition)
    return keys.length === 1 && keys[0]?.primaryKeyPosition === 1 && keys[0].nullable !== true ? keys[0] : undefined
}

export function getFixedRowFilters(query: WorkspaceQuery, row: RowBinding): WorkspaceQuery["filters"] {
    if (row.tableQuery.id === query.id) return query.filters
    return [...row.tableQuery.filters, ...query.filters]
}

function boundQuery(document: WorkspaceDocument, queryId: string): WorkspaceQuery {
    const query = document.queries.find((item) => item.id === queryId)
    if (!query) throw new ServiceError("invalid_input", "组件绑定的查询不存在。", "workspace_invalid_query")
    return query
}

function bindFilteredQuery(component: DataComponent, query: WorkspaceQuery, controls?: WorkspaceControl[]): ComponentBinding {
    const runtimeConditions = controls?.reduce((count, control) => count + (control.operator === "range" ? 2 : 1), 0) ?? 0
    if (query.filters.length + runtimeConditions > WORKSPACE_QUERY_FILTER_LIMIT) {
        throw new ServiceError(
            "invalid_input",
            `固定条件和筛选控件合计最多可用 ${WORKSPACE_QUERY_FILTER_LIMIT} 项条件。请减少固定条件或筛选控件。`,
            "workspace_invalid_control_binding",
        )
    }
    return { component, query, controls }
}

export function getWorkspaceComponentBinding(document: WorkspaceDocument, componentId: string): ComponentBinding {
    const interactive = document.version === 2 ? document.components.find((item) => item.id === componentId) : undefined
    const component = document.version === 2 ? interactive : document.components.find((item) => item.id === componentId)
    if (!component || component.type === "placeholder") throw new ServiceError("not_found", "没有可查询的工作台组件。")
    const query = boundQuery(document, component.queryId)
    if (interactive?.type === "table") return bindFilteredQuery(component, query, interactive.controls)
    if (interactive?.type === "count" && document.version === 2) {
        const countQuery = { ...query, filters: [...query.filters, ...(interactive.filters ?? [])] }
        if (!interactive.filtersFrom) return bindFilteredQuery(component, countQuery)
        const { tableId, controlIds } = interactive.filtersFrom
        const table = document.components.find((item) => item.id === tableId)
        const controls = table?.type === "table" && table.queryId === query.id
            ? table.controls?.filter((control) => controlIds.includes(control.id))
            : undefined
        if (!controls || controls.length !== controlIds.length) {
            throw new ServiceError("invalid_input", "统计指标只能使用同一查询的表格中已绑定的筛选。", "workspace_invalid_control_binding")
        }
        return bindFilteredQuery(component, countQuery, controls)
    }
    if (interactive?.type !== "detail" || !interactive.rowFrom) return { component, query }

    const { componentId: tableId, keyField } = interactive.rowFrom
    const table = document.components.find((item) => item.id === tableId)
    if (table?.type !== "table") {
        throw new ServiceError("invalid_input", "行详情必须绑定到同一工作台中的表格。", "workspace_invalid_row_binding")
    }
    const tableQuery = boundQuery(document, table.queryId)
    if (tableQuery.datasourceId !== query.datasourceId || tableQuery.table !== query.table || !tableQuery.fields.includes(keyField)) {
        throw new ServiceError("invalid_input", "行详情和表格必须查询同一张表，并由表格返回行主键。", "workspace_invalid_row_binding")
    }
    return { component, query, row: { keyField, tableQuery } }
}

function validateBoundQuery(query: WorkspaceQuery, sources: WorkspaceBindingSources): { source: WorkspaceBindingSource; table: DatasourceTable } {
    const source = sources.get(query.datasourceId)
    if (!source) throw new ServiceError("invalid_input", "工作台使用的数据源不在可用范围内。", "workspace_source_unavailable")
    try {
        query.filters.forEach(validateFilterOperands)
    } catch {
        throw new ServiceError("invalid_input", "包含筛选需要文本，空值仅支持等于和不等于。", "workspace_invalid_filter_operand")
    }
    const { table } = resolveQueryTable(query, source.tables, source.engine, source.relations)
    return { source, table }
}

function validateControls(
    controls: readonly WorkspaceControl[],
    table: DatasourceTable,
    engine: DatasourceEngine,
): void {
    const columns = new Map(table.columns.map((column) => [column.name, column]))
    for (const control of controls) {
        const field = columns.get(control.field)
        const actualType = field && datasourceFieldType(field.type, engine)
        if (!actualType || actualType !== control.valueType || !supportsWorkspaceControl(control.operator, actualType)) {
            throw new ServiceError(
                "invalid_input",
                "筛选控件必须绑定到可用字段，且筛选方式与数据库字段类型一致。",
                "workspace_invalid_control_binding",
            )
        }
    }
}

function validateFixedFilters(filters: WorkspaceQuery["filters"], table: DatasourceTable, engine: DatasourceEngine, count = false): void {
    const reason = count ? "workspace_invalid_count_filter" : "workspace_invalid_filter_operand"
    const columns = new Map(table.columns.map((column) => [column.name, column]))
    for (const { field, operator, value } of filters) {
        if (value === null) continue // validateBoundQuery already restricts this to IS [NOT] NULL.
        const column = columns.get(field)
        const type = column && datasourceFieldType(column.type, engine)
        if (!type) {
            throw new ServiceError("invalid_input", "此字段类型的固定筛选暂时只支持判断空值。", reason)
        }
        if (operator === "contains" && type !== "text") {
            throw new ServiceError("invalid_input", "包含条件需要文本字段。", reason)
        }
        if (type === "text" && value === "") continue // An explicitly stored empty string is a valid fixed condition.
        try {
            parseFilterValue(value, type, engine)
        } catch (error) {
            if (!(error instanceof ServiceError)) throw error
            throw new ServiceError("invalid_input", `固定条件的值与字段类型不符。${error.message}`, reason)
        }
    }
}

export function validateWorkspaceComponentBinding(
    binding: ComponentBinding,
    sources: WorkspaceBindingSources,
): "text" | "integer" | undefined {
    const { controls, query, row } = binding
    const { source, table } = validateBoundQuery(query, sources)
    if (binding.component.type === "count" && binding.component.filters?.length) {
        validateFixedFilters(binding.component.filters, table, source.engine, true)
    }
    if (controls) validateControls(controls, table, source.engine)
    if (!row) return undefined

    validateBoundQuery(row.tableQuery, sources)
    if (row.tableQuery.id !== query.id && row.tableQuery.lookup) {
        const aliases = new Set(row.tableQuery.lookup.fields.map(({ as }) => as))
        for (const filter of row.tableQuery.filters.filter(({ field }) => aliases.has(field))) {
            const projection = row.tableQuery.lookup.fields.find(({ as }) => as === filter.field)
            if (row.tableQuery.lookup.relationId !== query.lookup?.relationId ||
                !query.lookup.fields.some(({ as, field }) => as === filter.field && field === projection?.field)) {
                throw new ServiceError("invalid_input", "行详情必须保留来源表格的关联筛选绑定。", "workspace_invalid_row_binding")
            }
        }
    }
    const fullTable = source.primaryKeyTables.find((item) => item.name === table.name)
    const key = fullTable && getWorkspacePrimaryKey(fullTable)
    const keyType = key && datasourceFieldType(key.type, source.engine)
    if (!key || key.name !== row.keyField || (keyType !== "integer" && keyType !== "text")) {
        throw new ServiceError("invalid_input", "行详情需要一个可验证的文本或整数单列主键。", "workspace_invalid_row_binding")
    }
    if (getFixedRowFilters(query, row).length + 1 > WORKSPACE_QUERY_FILTER_LIMIT) {
        throw new ServiceError("invalid_input", "表格与行详情的固定条件过多，无法添加主键条件。", "workspace_invalid_row_binding")
    }
    return keyType
}

/** Restored filters keep their exact values only on the original source, table and projection. */
function filtersToValidate(query: WorkspaceQuery, original?: WorkspaceQuery) {
    if (!original || original.datasourceId !== query.datasourceId || original.table !== query.table ||
        JSON.stringify(original.lookup) !== JSON.stringify(query.lookup)) return query.filters
    return query.filters.filter((filter) => !original.filters.some(
        (prior) => prior.field === filter.field && prior.operator === filter.operator && prior.value === filter.value,
    ))
}

/** For AI, supply only scoped tables and keep full primary key metadata server-side. */
export function validateWorkspaceBindings(
    document: WorkspaceDocument,
    sources: WorkspaceBindingSources,
    previousQueries?: ReadonlyMap<string, WorkspaceQuery>,
): void {
    for (const query of document.queries) {
        const { source, table } = validateBoundQuery(query, sources)
        validateFixedFilters(filtersToValidate(query, previousQueries?.get(query.id)), table, source.engine)
    }
    if (document.version === 1) return

    for (const component of document.components) {
        if (component.type === "placeholder") continue
        validateWorkspaceComponentBinding(getWorkspaceComponentBinding(document, component.id), sources)
    }
}
