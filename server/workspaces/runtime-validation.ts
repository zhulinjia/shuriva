import { recordConditions } from "../datasources/sql/record-conditions.js"
import { blocksRecordWrites, getWorkspacePrimaryKey } from "../../shared/datasource-metadata.js"
import type { DatasourceTable } from "../../shared/schemas/datasource-metadata.js"
import { controlField, datasourceFieldType } from "../datasources/field-capabilities.js"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import { WORKSPACE_QUERY_FILTER_LIMIT } from "../../shared/schemas/workspace.js"
import { recordLayoutFields } from "../../shared/schemas/workspace-blocks/record-view.js"
import type { WorkspaceControl, WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import { isRowsMetadataComplete } from "../actions/read-catalog.js"
import type { QueryRelation } from "../datasources/query.js"
import { validateFilterOperands, resolveQueryTable } from "../datasources/query.js"
import { isDateTime } from "../datasources/query-binding.js"
import { resolveRowsRelation } from "../datasources/related-rows.js"
import { ServiceError } from "../errors.js"
import { comparisonValue, invalidParams, validateFixedFilters } from "../datasources/filter-values.js"
import { validateTransformBindings } from "./transform-policy.js"
import { allowField, canUseOutput, guardJoin, policyTable, restricted } from "../datasources/access-policy.js"
import type { SourceAccess } from "../../shared/schemas/source-access.js"
import { getFixedRowFilters, getWorkspaceComponentBinding, invalidRowsBinding, type ComponentBinding } from "./component-binding.js"

export { getFixedRowFilters, getWorkspaceComponentBinding }

export type WorkspaceBindingSource = {
    access?: SourceAccess
    engine: DatasourceEngine
    tables: readonly DatasourceTable[]
    primaryKeyTables: readonly (DatasourceTable & { recordWriteBlocked?: boolean })[]
    relations?: readonly QueryRelation[]
    warnings?: readonly string[]
}

type DataComponent = ComponentBinding["component"]
export type WorkspaceBindingSources = ReadonlyMap<string, WorkspaceBindingSource>

export function resolveBindingTable(query: WorkspaceQuery, source: WorkspaceBindingSource) {
    return resolveQueryTable(query, source.tables, source.engine, source.relations, "", source.access)
}

export function validateQueryBinding(query: WorkspaceQuery, sources: WorkspaceBindingSources, countFilters?: WorkspaceQuery["filters"]) {
    const source = sources.get(query.datasourceId)
    if (!source) throw new ServiceError("invalid_input", "工作台使用的数据源不在可用范围内。", "workspace_source_unavailable")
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
    validateFixedFilters(query.filters, resolved.inputTable, source.engine, countFilters)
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
    if (component.type === "chart" && component.time?.range && query.timeAxis) {
        periods.push({ field: query.timeAxis.field, range: component.time.range })
    }
    for (const period of periods) {
        const column = source.tables.find(t => t.name === query.table)?.columns.find(c => c.name === period.field)
        if (source.access) allowField(policyTable(source.access, query.table), period.field)
        if (!column || !isDateTime(column.type)) {
            invalidParams("时段需要可筛选的源表日期或时间字段。")
        }
    }
    if (source.access) {
        const fields = [
            ...(controls ?? []), ...(component.type === "count" ? component.filters ?? [] : []), ...periods,
        ]
        for (const { field } of fields) {
            if (query.inputs?.includes(field)) allowField(policyTable(source.access, query.table), field)
        }
        if (row) allowField(policyTable(source.access, query.table), row.keyField)
        if (parent) {
            const parentPolicy = policyTable(source.access, parent.query.table)
            guardJoin(source.access, query.table, parent.rowsFrom.childField, parent.query.table, parent.rowsFrom.keyField)
            if (parent.period) allowField(parentPolicy, parent.period.field)
            for (const control of parent.controls ?? []) allowField(parentPolicy, control.field)
        }
    }
}

function validateTableFeatures(component: Extract<DataComponent, { type: "table" }>, query: WorkspaceQuery, projection: Projection) {
    const { source, outputTable } = projection
    if ("recordView" in component && component.recordView) {
        const view = component.recordView
        const check = (field: string) => {
            if (!canUseOutput(source.access, query, field, projection)) restricted()
        }
        if (view.kind === "list" || view.kind === "cards") recordLayoutFields(view).forEach(check)
        if (view.kind === "insight" || view.kind === "alert") {
            check(view.valueField)
            const field = outputTable.columns.find(column => column.name === view.valueField)
            const type = field && datasourceFieldType(field.type, source.engine)
            if (type !== "number" && type !== "integer") invalidParams("洞察或预警需要可用的数值字段。")
        }
        if (view.kind === "tree") { check(view.idField); check(view.parentField) }
        if (view.kind === "kanban") check(view.groupField)
        if (view.kind === "calendar") check(view.dateField)
    }
    if ("form" in component && component.form) {
        if (component.form.operations.some(op => op !== "insert")) {
            try { recordConditions(query, source.engine) } catch {
                invalidParams("修改和删除要求单表原始字段及可在写入时重验的条件，不能使用分组、截断或复杂表达式。")
            }
        }
        const base = source.primaryKeyTables.find(table => table.name === query.table)
        const key = base && getWorkspacePrimaryKey(base)
        if (source.engine === "file" || !base || base.recordWriteBlocked || blocksRecordWrites(base) ||
            !key || key.nullable !== false || key.name !== component.form.keyField) {
            invalidParams("表单需要支持写入的普通表及非空单列主键。请核对数据源结构。")
        }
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
    if (component.chartType === "scatter" && !numeric(component.xField)) {
        throw new ServiceError("invalid_input", "散点图横轴须绑定数值字段。", "workspace_invalid_chart_binding")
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
            relation.childField !== rowsFrom.childField || !source.tables.find(t => t.name === query.table)?.columns.some(({ name }) => name === rowsFrom.childField)) {
            invalidRowsBinding()
        }
        return relation.keyType
    }
    if (!row) return undefined

    validateQueryBinding(row.tableQuery, sources)
    if (row.tableQuery.identity !== row.keyField || query.identity !== row.keyField) invalidRowsBinding()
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
    capture?: (projection: ReturnType<typeof resolveQueryTable>) => void,
): "text" | "integer" | undefined {
    return validateComponent(binding, sources, capture)
}

function validateComponent(binding: ComponentBinding, sources: WorkspaceBindingSources,
    capture?: (projection: Projection) => void, projections?: Map<WorkspaceQuery, Projection>) {
    const { component, controls, query } = binding
    const filters = component.type === "count" ? component.filters : undefined
    // A count with additional filters requires its own operand checks. No
    // projection, including a successful result, survives this synchronous pass.
    const prior = !filters?.length && projections?.get(query)
    const projection = prior || validateQueryBinding(query, sources, filters)
    if (!prior && !filters?.length) projections?.set(query, projection)
    const { source, inputTable } = projection
    const owner = binding.scopeOwner
    if (owner) {
        const { dataset } = validateQueryBinding(owner, sources)
        if (!dataset.inspection) invalidParams("无法按原 SQL 还原明细范围，请使用单表直接投影或单行聚合。")
        // An output alias may shadow a different source field with the same name.
        if (binding.scopeFields?.some(({ field, localOutput }) =>
            !owner.inputs?.includes(field) && dataset.origins.get(field)?.field !== field ||
            localOutput && projection.dataset.origins.get(field)?.field !== field)) {
            invalidParams("卡片明细的筛选须绑定原始字段，不能将结果别名或聚合值当作同名源列。")
        }
    }
    const group = projection.dataset.grouping
    if (binding.opensPointDetail && (component.type !== "chart" || group?.output !== component.xField ||
        group.calendar !== !!query.timeAxis || controls?.some(c => !query.inputs?.includes(c.field) &&
            (group.calendar || c.field !== group.output)))) {
        invalidParams("图表点选要求可准确还原的单表分组和筛选条件。")
    }
    if (binding.parent && (!projection.dataset?.inspection || projection.dataset.annotations ||
        query.fields.some(field => projection.dataset?.origins.get(field)?.field !== field))) {
        invalidParams("关联明细需要单表原始列，不能使用截断、重命名或聚合。")
    }
    validateFilterAccess(binding, projection)
    if (component.type === "table") validateTableFeatures(component, query, projection)
    if ("transforms" in component && component.transforms?.length) {
        validateTransformBindings(component, query, source.engine, projection)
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
    onFailure?: (componentIndex: number) => void,
    onValidated?: (componentIndex: number, dataset: Projection["dataset"]) => void,
): void {
    const projections = new Map<WorkspaceQuery, Projection>()
    for (const [index, component] of document.components.entries()) {
        if (component.type === "placeholder" || (selectedQueries && !selectedQueries.has(component.queryId))) continue
        try {
            const binding = getWorkspaceComponentBinding(document, component.id)
            validateComponent(binding, sources, onValidated && (projection => onValidated(index, projection.dataset)), projections)
        } catch (error) {
            onFailure?.(index)
            throw error
        }
    }
}
