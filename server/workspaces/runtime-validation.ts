import { subviewIssue, subviewOf } from "../../shared/workspace-subviews.js"
import { isDeepStrictEqual } from "node:util"
import type { DatasourceColumn, DatasourceTable } from "../../shared/schemas/datasource-metadata.js"
import { datasourceFieldType } from "../datasources/field-capabilities.js"
import { supportsWorkspaceControl } from "../../shared/workspace-controls.js"
import { chartLinkBudget, chartLinkOwner, chartLinkTargets, isPlainRowsQuery, WORKSPACE_QUERY_FILTER_LIMIT } from "../../shared/schemas/workspace.js"
import { reservedConditions } from "../../shared/schemas/workspace-blocks/table-views.js"
import type { WorkspaceControl, WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import { isRowsMetadataComplete } from "../actions/read-catalog.js"
import type { QueryRelation } from "../datasources/query.js"
import { validateFilterOperands, resolveQueryTable } from "../datasources/query.js"
import { isDateTime } from "../datasources/query-binding.js"
import { resolveRowsRelation } from "../datasources/related-rows.js"
import { ServiceError } from "../errors.js"
import { invalidParams, parseFilterValue } from "../datasources/filter-values.js"
import { validateDisplayBinding, type DisplayBindingMode } from "./display-binding.js"
import { validateTransformBindings } from "./transform-policy.js"

import { allowField, canUseOutput, guardRead, policyTable, restricted } from "../datasources/access-policy.js"
import type { SourceAccess } from "../../shared/schemas/source-access.js"

export type WorkspaceBindingSource = {
    access?: SourceAccess
    engine: DatasourceEngine
    tables: readonly DatasourceTable[]
    primaryKeyTables: readonly DatasourceTable[]
    relations?: readonly QueryRelation[]
    warnings?: readonly string[]
    reservedLookupNames?: ReadonlyMap<string, ReadonlySet<string>>
}

type DataComponent = Exclude<WorkspaceDocument["components"][number], { type: "placeholder" }>
type InteractiveTable = Extract<Extract<WorkspaceDocument, { version: 2 }>["components"][number], { type: "table" }>
export type WorkspaceBindingSources = ReadonlyMap<string, WorkspaceBindingSource>
type RowBinding = { keyField: string; tableQuery: WorkspaceQuery; linkFilters: number }
type ParentBinding = { query: WorkspaceQuery; controls?: WorkspaceControl[]; rowsFrom: NonNullable<InteractiveTable["rowsFrom"]> }
type ComponentBinding = {
    component: DataComponent
    query: WorkspaceQuery
    controls?: WorkspaceControl[]
    row?: RowBinding
    parent?: ParentBinding
}

export function getWorkspacePrimaryKey(table: DatasourceTable): DatasourceColumn | undefined {
    if (table.kind === "view") return undefined
    const keys = table.columns.filter((column) => column.primaryKeyPosition)
    return keys.length === 1 && keys[0]?.primaryKeyPosition === 1 && keys[0].nullable !== true ? keys[0] : undefined
}

export function getFixedRowFilters(query: WorkspaceQuery, row: RowBinding): WorkspaceQuery["filters"] {
    if (row.tableQuery.id === query.id || isDeepStrictEqual(row.tableQuery.filters, query.filters)) return query.filters
    return [...row.tableQuery.filters, ...query.filters]
}

function boundQuery(document: WorkspaceDocument, queryId: string): WorkspaceQuery {
    const query = document.queries.find((item) => item.id === queryId)
    if (!query) throw new ServiceError("invalid_input", "组件绑定的查询不存在。", "workspace_invalid_query")
    return query
}

function bindFilteredQuery(component: DataComponent, query: WorkspaceQuery, reserved: number, controls?: WorkspaceControl[]): ComponentBinding {
    if ("pageFilters" in component && component.pageFilters) controls = [...(controls ?? []), ...component.pageFilters]
    const dates = component.type === "chart" && component.time && component.time.range !== "all" ? 2 : 0
    if (reservedConditions(query.filters.length + reserved + dates, controls) > WORKSPACE_QUERY_FILTER_LIMIT) {
        throw new ServiceError(
            "invalid_input",
            `固定条件、筛选控件和联动条件合计最多可用 ${WORKSPACE_QUERY_FILTER_LIMIT} 项条件。请减少筛选条件。`,
            "workspace_invalid_control_binding",
        )
    }
    return { component, query, controls }
}

function invalidRowsBinding(): never {
    throw new ServiceError("invalid_input", "关联列表绑定不可用或关系已变更，请核对父表、子表和关联字段后重新绑定。", "workspace_invalid_rows_binding")
}

export function getWorkspaceComponentBinding(document: WorkspaceDocument, componentId: string): ComponentBinding {
    const interactive = document.version === 2 ? document.components.find((item) => item.id === componentId) : undefined
    const component = document.version === 2 ? interactive : document.components.find((item) => item.id === componentId)
    if (!component || component.type === "placeholder") throw new ServiceError("not_found", "没有可查询的工作台组件。")
    const query = boundQuery(document, component.queryId)
    if (document.version === 2) {
        const view = subviewOf(component)
        if (view && subviewIssue(document, componentId)) invalidParams("子视图归属无效。")
        if (view?.event === "inspect") {
            const card = document.components.find(c => c.id === view.ownerId)
            if (card?.type !== "count" && card?.type !== "metric") invalidParams("找不到明细所属卡片。")
            const base = boundQuery(document, card.queryId)
            const filters = [...base.filters, ...(card.type === "count" ? card.filters ?? [] : []),
                ...query.filters, ...(component.type === "count" ? component.filters ?? [] : [])]
            const local = interactive?.type === "table" ? interactive.controls ?? [] : []
            const controls = [...(card.pageFilters ?? []), ...local]
            if (new Set(controls.map(c => c.id)).size !== controls.length) invalidParams("明细控件和卡片筛选不能重名。")
            return bindFilteredQuery(component, { ...query, filters }, 0, controls)
        }
        const related = interactive?.type === "table" && interactive.rowsFrom
        const shared = document.components.some((item) => item.type !== "placeholder" && item.id !== componentId &&
            item.queryId === query.id && (related || (item.type === "table" && item.rowsFrom)))
        if (shared) invalidRowsBinding()
    }
    const linkFilters = chartLinkBudget(document, chartLinkOwner(component))
    if (interactive?.type === "table" && document.version === 2) {
        const { rowsFrom } = interactive
        const binding = bindFilteredQuery(component, query, rowsFrom ? 0 : linkFilters, interactive.controls)
        if (!rowsFrom) return binding
        const table = document.components.find((item) => item.id === rowsFrom.componentId)
        if (table?.type !== "table" || table.rowsFrom) invalidRowsBinding()
        const parent = boundQuery(document, table.queryId)
        if (parent.datasourceId !== query.datasourceId || parent.table === query.table || !parent.fields.includes(rowsFrom.keyField) ||
            !isPlainRowsQuery(parent) || !isPlainRowsQuery(query)) {
            invalidRowsBinding()
        }
        // The EXISTS subquery applies the selection and its parent key on the parent table, not the child.
        const { controls } = bindFilteredQuery(table, parent, linkFilters ? linkFilters + 1 : 0, table.controls)
        return { ...binding, parent: { query: parent, controls, rowsFrom } }
    }
    if (interactive?.type === "count" && document.version === 2) {
        const countQuery = { ...query, filters: [...query.filters, ...(interactive.filters ?? [])] }
        if (!interactive.filtersFrom) return bindFilteredQuery(component, countQuery, linkFilters)
        const { tableId, controlIds } = interactive.filtersFrom
        const table = document.components.find((item) => item.id === tableId)
        const controls = table?.type === "table" && table.queryId === query.id
            ? table.controls?.filter((control) => controlIds.includes(control.id))
            : undefined
        if (!controls || controls.length !== controlIds.length) {
            throw new ServiceError("invalid_input", "统计指标只能使用同一查询的表格中已绑定的筛选。", "workspace_invalid_control_binding")
        }
        return bindFilteredQuery(component, countQuery, linkFilters, controls)
    }
    if (interactive?.type !== "detail" || !interactive.rowFrom) return bindFilteredQuery(component, query, linkFilters)

    const { componentId: tableId, keyField } = interactive.rowFrom
    const table = document.components.find((item) => item.id === tableId)
    if (table?.type !== "table" || ("rowsFrom" in table && table.rowsFrom)) {
        throw new ServiceError("invalid_input", "行详情必须绑定到同一工作台中的表格。", "workspace_invalid_row_binding")
    }
    const tableQuery = boundQuery(document, table.queryId)
    if ([tableQuery, query].some((item) => item.sql || item.distinct || item.groupBy?.length || item.aggregates?.length || item.timeBucket)) {
        throw new ServiceError("invalid_input", "行详情必须绑定到能按主键定位的原始记录。", "workspace_invalid_row_binding")
    }
    if (tableQuery.datasourceId !== query.datasourceId || tableQuery.table !== query.table || !tableQuery.fields.includes(keyField)) {
        throw new ServiceError("invalid_input", "行详情和表格必须查询同一张表，并由表格返回行主键。", "workspace_invalid_row_binding")
    }
    return { component, query, row: { keyField, tableQuery, linkFilters } }
}

function validateBoundQuery(query: WorkspaceQuery, sources: WorkspaceBindingSources) {
    const source = sources.get(query.datasourceId)
    if (!source) throw new ServiceError("invalid_input", "工作台使用的数据源不在可用范围内。", "workspace_source_unavailable")
    try {
        query.filters.forEach(validateFilterOperands)
        query.having?.forEach(validateFilterOperands)
    } catch {
        throw new ServiceError("invalid_input", "包含筛选需要文本，空值仅支持等于和不等于。", "workspace_invalid_filter_operand")
    }
    const resolved = resolveQueryTable(query, source.tables, source.engine, source.relations, source.reservedLookupNames?.get(query.table), "", source.access)
    if (source.access && !query.sql) {
        guardRead(source.access, query, resolved.relation?.toTable)
        if (resolved.relation) {
            for (const mapping of resolved.relation.mappings) {
                allowField(policyTable(source.access, query.table), mapping.from, "join")
                allowField(policyTable(source.access, resolved.relation.toTable), mapping.to!, "join")
            }
        }
    }
    if (query.having?.length) validateFixedFilters(query.having, resolved.outputTable, source.engine)
    return { source, ...resolved }
}

export function getChartLinkBinding(document: WorkspaceDocument, sourceId: string, targetId: string) {
    if (document.version !== 2) invalidParams("当前工作台不支持图表联动。")
    const source = document.components.find((item) => item.id === sourceId)
    const target = document.components.find(item => item.id === targetId)
    const view = subviewOf(target)
    if (view?.event === "point" && view.ownerId === sourceId && !subviewIssue(document, targetId)) {
        return getWorkspaceComponentBinding(document, sourceId)
    }
    if (source?.type !== "chart" || view || !source.links?.includes(targetId) ||
        !chartLinkTargets(document, source).some((target) => target.id === targetId)) {
        invalidParams("当前组件未绑定该图表联动。")
    }
    return getWorkspaceComponentBinding(document, sourceId)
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
    displayMode: DisplayBindingMode = "draft",
    capture?: (projection: ReturnType<typeof resolveQueryTable>) => void,
): "text" | "integer" | undefined {
    const { component, controls, query, row, parent } = binding
    const projection = validateBoundQuery(query, sources)
    const { source, inputTable, outputTable } = projection
    if (source.access && !query.sql) {
        const fields = [
            ...(controls ?? []), ...(component.type === "count" ? component.filters ?? [] : []),
        ]
        for (const { field } of fields) {
            const lookup = query.lookup?.fields.find(f => f.as === field)
            const name = lookup ? projection.relation!.toTable : query.table
            allowField(policyTable(source.access, name), lookup?.field ?? field, "filter")
        }
        if (row) allowField(policyTable(source.access, query.table), row.keyField, "filter")
        if (parent) {
            const parentPolicy = policyTable(source.access, parent.query.table)
            allowField(parentPolicy, parent.rowsFrom.keyField, "join")
            allowField(policyTable(source.access, query.table), parent.rowsFrom.childField, "join")
            for (const control of parent.controls ?? []) allowField(parentPolicy, control.field, "filter")
        }
    }
    if (component.type === "table" && "recordView" in component && component.recordView) {
        const view = component.recordView
        const check = (field: string, use: "aggregate" | "filter") => {
            if (!canUseOutput(source.access, query, field, use, projection)) restricted()
        }
        if (view.kind === "insight" || view.kind === "alert") {
            check(view.valueField, view.kind === "insight" ? "aggregate" : "filter")
            const field = outputTable.columns.find(column => column.name === view.valueField)
            const type = field && datasourceFieldType(field.type, source.engine)
            if (type !== "number" && type !== "integer") invalidParams("洞察或预警需要可用的数值字段。")
        }
        if (view.kind === "tree") { check(view.idField, "filter"); check(view.parentField, "filter") }
        if (view.kind === "kanban") check(view.groupField, "filter")
        if (view.kind === "calendar") check(view.dateField, "filter")
    }
    if (component.type === "table" && "form" in component && component.form) {
        const base = source.primaryKeyTables.find(table => table.name === query.table)
        const key = base && getWorkspacePrimaryKey(base)
        if (source.engine === "file" || !key || key.name !== component.form.keyField) invalidParams("表单需要真实数据表中的单列主键。")
    }
    capture?.(projection)
    if ("transforms" in component && component.transforms?.length) {
        validateTransformBindings(component, query, source.engine, projection)
    }
    if (component.type === "table" && "columns" in component) {
        validateDisplayBinding(component, query, source.engine, projection, displayMode)
    }
    if (component.type === "chart") {
        const columns = new Map(outputTable.columns.map(({ name, type }) => [name, type]))
        const measures = [component.yField, ...(component.series ?? []).map(({ field }) => field)]
        const numeric = (field: string) => {
            const column = columns.get(field)
            const type = column && datasourceFieldType(column, source.engine)
            return type === "integer" || type === "number"
        }
        if (!columns.has(component.xField) || measures.some((field) => field === component.xField || !numeric(field))) {
            throw new ServiceError("invalid_input", "图表横轴和各项指标须绑定不同的输出字段，指标须为数值。", "workspace_invalid_chart_binding")
        }
        if (component.chartType === "scatter" && (!numeric(component.xField) ||
            component.transforms?.some((script) => script.target === component.xField))) {
            throw new ServiceError("invalid_input", "散点图横轴须绑定未使用显示脚本的数值字段。", "workspace_invalid_chart_binding")
        }
        if (component.links?.length) {
            const type = columns.get(component.xField)!
            if (!datasourceFieldType(type, source.engine) && !isDateTime(type) && type.trim().toLowerCase() !== "uuid") {
                invalidParams("联动横轴需要可精确比较的分组字段。")
            }
        }
        if (component.splitBy) {
            const split = columns.get(component.splitBy)
            if (!split || (!datasourceFieldType(split, source.engine) && !isDateTime(split) && split.trim().toLowerCase() !== "uuid")) {
                throw new ServiceError("invalid_input", "系列拆分需要可识别的标量分组字段。", "workspace_invalid_chart_binding")
            }
        }
    }
    if (component.type === "count" && component.filters?.length) {
        validateFixedFilters(component.filters, inputTable, source.engine, true)
    }
    if (controls) validateControls(controls, inputTable, source.engine)
    if (parent) {
        const { rowsFrom } = parent
        if (!isRowsMetadataComplete(source.warnings ?? [])) invalidRowsBinding()
        const { inputTable: parentTable } = validateBoundQuery(parent.query, sources)
        if (parent.controls) validateControls(parent.controls, parentTable, source.engine)
        // Verify key shape against complete metadata and visibility against the authorized projection.
        const relation = resolveRowsRelation(
            query.datasourceId, source.engine, source.primaryKeyTables, source.relations ?? [], rowsFrom.relationId,
        )
        if (!relation || relation.parentTable !== parent.query.table || relation.childTable !== query.table ||
            relation.mappingFingerprint !== rowsFrom.mappingFingerprint || relation.keyField !== rowsFrom.keyField ||
            relation.keyType !== rowsFrom.keyType ||
            relation.childField !== rowsFrom.childField || !inputTable.columns.some(({ name }) => name === rowsFrom.childField)) {
            invalidRowsBinding()
        }
        return relation.keyType
    }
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
    const fullTable = source.primaryKeyTables.find((item) => item.name === inputTable.name)
    const key = fullTable && getWorkspacePrimaryKey(fullTable)
    const keyType = key && datasourceFieldType(key.type, source.engine)
    if (!key || key.name !== row.keyField || (keyType !== "integer" && keyType !== "text")) {
        throw new ServiceError("invalid_input", "行详情需要一个可验证的文本或整数单列主键。", "workspace_invalid_row_binding")
    }
    if (getFixedRowFilters(query, row).length + row.linkFilters + 1 > WORKSPACE_QUERY_FILTER_LIMIT) {
        throw new ServiceError("invalid_input", "行详情的查询条件过多，请减少固定筛选条件。", "workspace_invalid_row_binding")
    }
    return keyType
}

/** Restored filters keep their exact values only on the original source, table and projection. */
function filtersToValidate(query: WorkspaceQuery, original?: WorkspaceQuery) {
    if (!original || original.datasourceId !== query.datasourceId || original.table !== query.table ||
        query.sql !== original.sql || JSON.stringify(original.lookup) !== JSON.stringify(query.lookup)) return query.filters
    const retained = [...original.filters]
    return query.filters.filter((filter) => {
        const index = retained.findIndex((prior) =>
            prior.field === filter.field && prior.operator === filter.operator && prior.value === filter.value,
        )
        if (index < 0) return true
        retained.splice(index, 1)
        return false
    })
}

export function validateQueryBinding(query: WorkspaceQuery, sources: WorkspaceBindingSources, previous?: WorkspaceQuery) {
    const { source, inputTable, table } = validateBoundQuery(query, sources)
    validateFixedFilters(filtersToValidate(query, previous), inputTable, source.engine)
    return table
}

/** AI validation always receives scoped metadata. Only a save may retain unchanged bindings. */
export function validateWorkspaceBindings(
    document: WorkspaceDocument,
    sources: WorkspaceBindingSources,
    previousQueries?: ReadonlyMap<string, WorkspaceQuery>,
    selectedQueries?: ReadonlySet<string>,
    displayMode: DisplayBindingMode = "draft",
): void {
    for (const query of document.queries) {
        if (selectedQueries && !selectedQueries.has(query.id)) continue
        validateQueryBinding(query, sources, previousQueries?.get(query.id))
    }
    if (document.version === 1) return

    for (const component of document.components) {
        if (component.type === "placeholder" || (selectedQueries && !selectedQueries.has(component.queryId))) continue
        const binding = getWorkspaceComponentBinding(document, component.id)
        validateWorkspaceComponentBinding(binding, sources, displayMode)
    }
}
