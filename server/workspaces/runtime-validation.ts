import { getWorkspacePrimaryKey } from "../../shared/datasource-metadata.js"
import type { DatasourceTable } from "../../shared/schemas/datasource-metadata.js"
import { controlField, datasourceFieldType } from "../datasources/field-capabilities.js"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import { WORKSPACE_QUERY_FILTER_LIMIT } from "../../shared/schemas/workspace.js"
import type { WorkspaceControl, WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import { isRowsMetadataComplete } from "../actions/read-catalog.js"
import type { QueryRelation } from "../datasources/query.js"
import { validateFilterOperands, resolveQueryTable } from "../datasources/query.js"
import { isDateTime } from "../datasources/query-binding.js"
import { resolveRowsRelation } from "../datasources/related-rows.js"
import { ServiceError } from "../errors.js"
import { comparisonValue, invalidParams, validateFixedFilters } from "../datasources/filter-values.js"
import { validateDisplayBinding, type DisplayBindingMode } from "./display-binding.js"
import { validateTransformBindings } from "./transform-policy.js"
import { allowField, canUseOutput, guardJoin, guardRead, policyTable, restricted } from "../datasources/access-policy.js"
import type { SourceAccess } from "../../shared/schemas/source-access.js"
import { getFixedRowFilters, getWorkspaceComponentBinding, invalidRowsBinding, type ComponentBinding } from "./component-binding.js"

export { getFixedRowFilters, getWorkspaceComponentBinding }

export type WorkspaceBindingSource = {
    resolveSavedSql?: (query: WorkspaceQuery) => ReturnType<typeof resolveQueryTable>
    validateMetric?: (query: WorkspaceQuery, controls?: readonly { field: string }[], periodField?: string) => number
    access?: SourceAccess
    engine: DatasourceEngine
    tables: readonly DatasourceTable[]
    primaryKeyTables: readonly DatasourceTable[]
    relations?: readonly QueryRelation[]
    warnings?: readonly string[]
    reservedLookupNames?: ReadonlyMap<string, ReadonlySet<string>>
}

type DataComponent = ComponentBinding["component"]
export type WorkspaceBindingSources = ReadonlyMap<string, WorkspaceBindingSource>

export function resolveBindingTable(query: WorkspaceQuery, source: WorkspaceBindingSource) {
    if (query.sql && source.resolveSavedSql) return source.resolveSavedSql(query)
    return resolveQueryTable(query, source.tables, source.engine, source.relations, source.reservedLookupNames?.get(query.table), "", source.access)
}

// Preserve the public error code while distinguishing aggregate operands from row filters.
export class InvalidHavingOperand extends ServiceError {
    constructor(error: ServiceError, readonly queryId: string, readonly position: number) {
        super(error.code, error.message, error.reason)
    }
}

export function validateQueryBinding(query: WorkspaceQuery, sources: WorkspaceBindingSources, countFilters?: WorkspaceQuery["filters"], binding?: ComponentBinding) {
    const source = sources.get(query.datasourceId)
    if (!source) throw new ServiceError("invalid_input", "工作台使用的数据源不在可用范围内。", "workspace_source_unavailable")
    if (query.metricId || binding?.metricOwner) {
        if (!source.validateMetric) invalidParams("当前来源无法验证该指标。")
        const fixed = query.metricId ? source.validateMetric(query, binding?.controls, binding?.period?.field) : 0
        const inherited = binding?.metricOwner ? source.validateMetric(binding.metricOwner, binding.controls) : 0
        const conditions = binding?.row ? getFixedRowFilters(query, binding.row).length + binding.row.linkFilters + 1 + (binding.period ? 2 : 0)
            : binding?.conditionCount ?? query.filters.length
        if (fixed + inherited + conditions > WORKSPACE_QUERY_FILTER_LIMIT) invalidParams("指标固定条件与组件筛选条件合计超出上限。")
    }
    if (isApiEngine(source.engine) !== !!query.api ||
        query.api && source.tables.find(t => t.name === query.table)?.api?.revision !== query.api.revision) {
        throw new ServiceError("invalid_input", "接口定义与查询不匹配，请重新绑定。", "workspace_source_changed")
    }
    try {
        query.filters.forEach(validateFilterOperands)
    } catch {
        throw new ServiceError("invalid_input", "包含筛选需要文本，空值仅支持等于和不等于。", "workspace_invalid_filter_operand")
    }
    const resolved = resolveBindingTable(query, source)
    if (source.access && !query.sql) {
        guardRead(source.access, query, resolved.relation)
    }
    validateFixedFilters(query.filters, resolved.inputTable, source.engine, countFilters)
    query.having?.forEach((filter, position) => {
        try {
            validateFilterOperands(filter)
            validateFixedFilters([filter], resolved.outputTable, source.engine)
        } catch (error) {
            if (error instanceof ServiceError && error.reason === "workspace_invalid_filter_operand") {
                throw new InvalidHavingOperand(error, query.id, position)
            }
            throw error
        }
    })
    return { source, ...resolved }
}

function validateControls(
    controls: readonly WorkspaceControl[],
    table: DatasourceTable,
    engine: DatasourceEngine,
): void {
    const columns = new Map(table.columns.map((column) => [column.name, column]))
    for (const control of controls) {
        const field = columns.get(control.field)
        const actual = field && controlField(field.type, engine)
        if (!actual || actual.valueType !== control.valueType || !actual.operators.includes(control.operator) ||
            (control.defaultValue !== undefined && (control.operator !== "eq" || actual.valueType !== "text"))) {
            throw new ServiceError(
                "invalid_input",
                "筛选控件必须绑定到可用字段，且筛选方式与数据库字段类型一致。",
                "workspace_invalid_control_binding",
            )
        }
        if (control.defaultValue !== undefined && field) comparisonValue(control.defaultValue, field, actual, engine, "eq")
    }
}

type Projection = ReturnType<typeof validateQueryBinding>

function validateFilterAccess({ component, controls, query, row, parent, period: fixedPeriod }: ComponentBinding, projection: Projection) {
    const { source } = projection
    const periods = fixedPeriod ? [fixedPeriod] : []
    if (component.type === "chart" && component.time?.range && query.timeBucket) {
        periods.push({ field: query.timeBucket.field, range: component.time.range })
    }
    for (const period of periods) {
        const column = projection.inputTable.columns.find(c => c.name === period.field)
        if (query.api || query.sql || !column || !isDateTime(column.type) || query.lookup?.fields.some(f => f.as === period.field)) {
            invalidParams("时段需要可筛选的源表日期或时间字段。")
        }
    }
    if (source.access && !query.sql) {
        const fields = [
            ...(controls ?? []), ...(component.type === "count" ? component.filters ?? [] : []), ...periods,
        ]
        for (const { field } of fields) {
            const lookup = query.lookup?.fields.find(f => f.as === field)
            const name = lookup ? projection.relation!.toTable : query.table
            allowField(policyTable(source.access, name), lookup?.field ?? field, "filter")
        }
        if (row) allowField(policyTable(source.access, query.table), row.keyField, "filter")
        if (parent) {
            const parentPolicy = policyTable(source.access, parent.query.table)
            guardJoin(source.access, query.table, parent.rowsFrom.childField, parent.query.table, parent.rowsFrom.keyField)
            if (parent.period) allowField(parentPolicy, parent.period.field, "filter")
            for (const control of parent.controls ?? []) allowField(parentPolicy, control.field, "filter")
        }
    }
}

function validateTableFeatures(component: Extract<DataComponent, { type: "table" }>, query: WorkspaceQuery, projection: Projection) {
    const { source, outputTable } = projection
    if ("recordView" in component && component.recordView) {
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
    if ("form" in component && component.form) {
        const base = source.primaryKeyTables.find(table => table.name === query.table)
        const key = base && getWorkspacePrimaryKey(base)
        if (source.engine === "file" || !key || key.name !== component.form.keyField) invalidParams("表单需要真实数据表中的单列主键。")
    }
}

function validateChart(component: Extract<DataComponent, { type: "chart" }>, { source, outputTable }: Projection, opensPointDetail = false) {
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
    const comparable = (field: string) => {
        const type = columns.get(field)
        return type && (datasourceFieldType(type, source.engine) || isDateTime(type) || type.trim().toLowerCase() === "uuid")
    }
    if (opensPointDetail && !comparable(component.xField)) {
        throw new ServiceError("invalid_input", "点选明细需要支持按值比较的横轴字段。", "workspace_invalid_chart_binding")
    }
    if (component.splitBy && !comparable(component.splitBy)) {
        throw new ServiceError("invalid_input", "系列拆分需要可识别的标量分组字段。", "workspace_invalid_chart_binding")
    }
}

function validateSelectionKey({ query, parent, row, period }: ComponentBinding, { source, inputTable }: Projection,
    sources: WorkspaceBindingSources): "text" | "integer" | undefined {
    if (parent) {
        const { rowsFrom } = parent
        if (!isRowsMetadataComplete(source.warnings ?? [])) invalidRowsBinding()
        const { inputTable: parentTable } = validateQueryBinding(parent.query, sources)
        if (parent.period && !parentTable.columns.some(c => c.name === parent.period!.field && isDateTime(c.type))) invalidRowsBinding()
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

    validateQueryBinding(row.tableQuery, sources)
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
    if (getFixedRowFilters(query, row).length + row.linkFilters + 1 + (period ? 2 : 0) > WORKSPACE_QUERY_FILTER_LIMIT) {
        throw new ServiceError("invalid_input", "行详情的查询条件过多，请减少固定筛选条件。", "workspace_invalid_row_binding")
    }
    return keyType
}

export function validateWorkspaceComponentBinding(
    binding: ComponentBinding,
    sources: WorkspaceBindingSources,
    displayMode: DisplayBindingMode = "draft",
    capture?: (projection: ReturnType<typeof resolveQueryTable>) => void,
): "text" | "integer" | undefined {
    const { component, controls, query } = binding
    const projection = validateQueryBinding(query, sources, component.type === "count" ? component.filters : undefined, binding)
    const { source, inputTable } = projection
    validateFilterAccess(binding, projection)
    if (component.type === "table") validateTableFeatures(component, query, projection)
    if ("transforms" in component && component.transforms?.length) {
        validateTransformBindings(component, query, source.engine, projection)
    }
    if (component.type === "table" && "columns" in component) {
        validateDisplayBinding(component, query, source.engine, projection, displayMode)
    }
    if (component.type === "chart") validateChart(component, projection, binding.opensPointDetail)
    if (controls) validateControls(controls, inputTable, source.engine)
    const key = validateSelectionKey(binding, projection, sources)
    capture?.(projection)
    return key
}

// Each selected query has at least one registered component. Resolve its effective filters before checking types.
export function validateWorkspaceBindings(
    document: WorkspaceDocument,
    sources: WorkspaceBindingSources,
    selectedQueries?: ReadonlySet<string>,
    displayMode: DisplayBindingMode = "draft",
): void {
    for (const component of document.components) {
        if (component.type === "placeholder" || (selectedQueries && !selectedQueries.has(component.queryId))) continue
        const binding = getWorkspaceComponentBinding(document, component.id)
        validateWorkspaceComponentBinding(binding, sources, displayMode)
    }
}
