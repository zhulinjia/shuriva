import { usesClock } from "../../shared/calendar-days.js"
import { isClockUnit } from "../../shared/time-grain.js"
import type { CalendarBounds } from "../../shared/schemas/time-range.js"
import { chartCalendar } from "../datasources/chart-window.js"
import { containingSubview } from "../../shared/workspace-subviews.js"
import { hasAccessPolicy, tablePolicy } from "../../shared/schemas/source-access.js"
import { workflowPageSupported } from "../../shared/schemas/workflow.js"
import { isSelectableRowKey, querySchema, WORKSPACE_QUERY_FILTER_LIMIT } from "../../shared/schemas/workspace.js"
import { canUseOutput, tableCapabilities } from "../datasources/access-policy.js"
import type { WorkspaceControl, WorkspaceDocument, WorkspaceQuery, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import { stableTransformGrouping } from "../../shared/schemas/browser-transform.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import { unavailable } from "../actions/bindings.js"
import type { ReadActionCatalog } from "../actions/read-catalog.js"
import type { ChartLinkConstraint, ParentConstraint, QueryExecutionOptions, QueryResultMode, RowIdentity } from "../datasources/contracts.js"
import { invalidParams, parseFilterValue } from "../datasources/filter-values.js"
import { validateChartQuery } from "../datasources/query.js"
import { applyTableOrder } from "../datasources/query-binding.js"
import { validateTableQuery } from "../datasources/table-query.js"
import { normalizeParentKey } from "../datasources/related-rows.js"
import { ServiceError } from "../errors.js"
import { controlField } from "../datasources/field-capabilities.js"
import type { FilterOption } from "../../shared/schemas/workspace-results.js"
import { assertReadEnabled, changedBindingQueries } from "./bindings.js"
import { assertMetricReferences } from "./metric-reference.js"
import { transformProjection } from "./transform-policy.js"
import type { TransformProjection } from "./transform-access.js"
import { getControlFilters } from "./filter-values.js"
import { getFixedRowFilters, getWorkspaceComponentBinding, validateWorkspaceComponentBinding } from "./runtime-validation.js"
import { readBindingSource, linkedChart, bindingMetadata, type ReadSource, type WorkspaceSources } from "./runtime-source.js"

export type ActionTarget = { identity: RowIdentity; purpose: "page" | "status" }
export type ComponentReadOptions = QueryExecutionOptions & {
    calendar?: (bounds: CalendarBounds) => void
    tableTotal?: boolean
    exportFields?: (fields: string[]) => void
    defaults?: (fields: ReturnType<typeof tableCapabilities> & { filterOptions?: FilterOption[] }) => void
    capture?: (value: TransformProjection) => void
}
export type ComponentOrigin = ({ kind: "saved"; target?: ActionTarget }
    | { kind: "preview"; baseline?: WorkspaceDocument; snapshot?: boolean }) & { catalog: ReadActionCatalog }

function checkedQuery(query: WorkspaceQuery) {
    const parsed = querySchema.safeParse(query)
    if (!parsed.success) invalidParams("固定条件和运行条件超出查询限制，请减少条件后重试。")
    return parsed.data
}

function queryPlan(
    query: WorkspaceQuery,
    resultMode: QueryResultMode,
    options: NonNullable<Parameters<WorkspaceSources["execute"]>[2]>,
) {
    return { query: checkedQuery(query), resultMode, options }
}

function controlFilters(
    declared: WorkspaceControl[] | undefined,
    values: WorkspaceRuntimeParams["controls"],
    engine: DatasourceEngine,
) {
    const controls = new Map(declared?.map((control) => [control.id, control]))
    return Object.entries(values ?? {}).flatMap(([id, value]) => {
        const control = controls.get(id)
        if (!control) invalidParams("请求包含未绑定的筛选条件。")
        return getControlFilters(control, value, engine)
    })
}

type ReadRequest = {
    document: WorkspaceDocument
    componentId: string
    params: WorkspaceRuntimeParams
    options: ComponentReadOptions
    origin: ComponentOrigin
}

function resolveRequest({ document, componentId, params, options, origin }: ReadRequest) {
    const binding = getWorkspaceComponentBinding(document, componentId)
    const { component, query, row, parent } = binding
    if (component.type === "table" && component.form?.standalone) invalidParams("独立新增表单不提供列表查询。")
    assertReadEnabled(origin.catalog, Boolean(parent))
    if (options.tableTotal && (component.type !== "table" || (origin.kind === "saved" && origin.target))) {
        invalidParams("只有表格组件可查询分页总数。")
    }
    if (parent && !params.parent) invalidParams("请先选择父表记录。")
    if (!parent && params.parent) invalidParams("该组件未绑定父表。")
    if (!row && params.rowKey !== undefined) invalidParams("该组件未绑定行主键。")
    const selection = params.link
    const view = containingSubview(document, component)
    if (view?.event === "point") {
        if (selection?.componentId !== view.ownerId) invalidParams("请在所属图表中选择数据点。")
    } else if (selection) invalidParams("只有图表所属的点选明细可以接收该选择。")
    if (view && origin.kind === "saved" && origin.target) invalidParams("子视图只允许读取数据。")
    if (selection && (origin.kind === "preview" ? origin.snapshot : origin.target)) {
        invalidParams("历史预览和记录操作不支持点选明细。")
    }
    const linked = selection && getWorkspaceComponentBinding(document, selection.componentId)
    const requestedControls = Object.keys(params.controls ?? {}).length
    if (params.table !== undefined) {
        if (component.type !== "table" || (origin.kind === "saved" && origin.target && !workflowPageSupported(params.table))) {
            invalidParams("该操作不接受表格查询选项。")
        }
        validateTableQuery(params.table, query)
        if (params.table.sorts && params.orderBy) invalidParams("只能指定一种排序方式。")
    }
    if (params.chart !== undefined) {
        if (component.type !== "chart" || component.xField !== query.timeBucket?.as ||
            (origin.kind === "saved" && origin.target)) {
            invalidParams("时间查询只能用于已绑定日期分组横轴的图表。")
        }
        validateChartQuery(params.chart, query)
        if (component.transforms?.length && (params.chart.clip || params.chart.anchor !== undefined && params.chart.range && !usesClock(params.chart.range))) invalidParams("已绑定脚本的图表不支持时间下钻。")
        if (params.chart.compare && (component.analysis?.comparison !== params.chart.compare ||
            component.transforms?.length || origin.kind === "preview" && origin.snapshot)) {
            invalidParams("请使用当前图表配置的对比方式。")
        }
    }
    // The script fingerprint includes the original grouping. A different grain cannot reuse or issue a grant for it.
    const settings = component.type === "chart" ? component.time : undefined
    const requested = params.chart ?? settings
    const regrouped = component.type === "chart" && !!query.timeBucket && (!!params.chart?.clip ||
        (query.timeBucket.unit ?? "day") !== "day" || (settings?.unit && settings.unit !== "day") ||
        (requested?.unit ? requested.unit !== "day" : !!requested?.range && !component.transforms?.length))
    if (regrouped && component.transforms?.length) invalidParams("请先移除图表脚本，再更改时间粒度。")
    return { binding, view, linked, selection, requestedControls, regrouped }
}

type RequestBinding = ReturnType<typeof resolveRequest>

function authorizeSelection({ params, options, origin, document, componentId }: ReadRequest,
    request: RequestBinding, source: ReadSource) {
    const { binding, view, linked, selection, regrouped } = request
    const { query, component, parent } = binding
    const display = component.type === "table" && "columns" in component && component.columns?.some((column) => column.displayPlan)
    const transforms = "transforms" in component && component.transforms?.length
    const scoped = origin.kind === "preview" && ((origin.snapshot && (display || !!transforms))
        || changedBindingQueries(document, origin.baseline).has(query.id))
    const metadata = new Map([[query.datasourceId, bindingMetadata(source, scoped, scoped || !!options.exportFields)]])
    let link: ChartLinkConstraint | undefined
    if (view?.event === "inspect") {
        const owner = getWorkspaceComponentBinding(document, view.ownerId)
        validateWorkspaceComponentBinding(owner, metadata, origin.kind === "saved" ? "stored" : "draft")
    }
    if (linked && selection) {
        validateWorkspaceComponentBinding(linked, metadata, origin.kind === "saved" ? "stored" : "draft")
        // Resolve controls against the source chart. Target and parent controls have separate namespaces.
        const { controls, ...params } = selection
        const filters = [...linked.query.filters, ...controlFilters(linked.controls, controls, source.engine)]
        if (linked.component.type === "chart" && !params.chart && linked.component.time?.range) {
            const { unit, range } = linked.component.time
            params.chart = { unit, range }
        }
        link = { query: checkedQuery({ ...linked.query, filters }), params, period: linked.period }
        if (params.chart) validateChartQuery(params.chart, link.query)
    }
    const target = options.capture && !view && !regrouped && !linkedChart(document, componentId) && document.components.find((item) => item.id === componentId &&
            stableTransformGrouping(item, query))
    const keyType = validateWorkspaceComponentBinding(binding, metadata, origin.kind === "saved" || origin.snapshot ? "stored" : "draft",
        (projection) => {
            const access = source.prepared.schema.preferences.access
            if (component.type === "table" && options.exportFields) {
                const denied = tablePolicy(access, query.table)?.export === false ||
                    parent && tablePolicy(access, parent.query.table)?.export === false
                options.exportFields(denied ? [] : query.fields.filter(name => canUseOutput(access, query, name, "export", projection)))
            }
            if (component.type === "table" && options.defaults) {
                const defaults = hasAccessPolicy(access) ? tableCapabilities(access, query, projection) : {}
                const filterOptions: FilterOption[] = []
                if (options.pageInfo && !(origin.kind === "preview" && origin.snapshot) && !query.api && !query.sql) {
                    for (const column of projection.outputTable.columns) {
                        if (!canUseOutput(access, query, column.name, "filter", projection)) continue
                        const type = controlField(column.type, source.engine)
                        if (type?.valueType === "date") filterOptions.push({ field: column.name, date: true })
                        if (type?.kind === "uuid" || type?.kind === "enum") filterOptions.push({ field: column.name, equalityOnly: true })
                    }
                    const base = source.prepared.schema.tables.find(t => t.name === query.table)
                    for (const control of component.controls ?? []) {
                        if (control.operator !== "eq" || query.lookup?.fields.some(f => f.as === control.field) ||
                            !canUseOutput(access, query, control.field, "filter", projection)) continue
                        const values = base?.columns.find(c => c.name === control.field)?.enumValues
                        if (values) {
                            const option = filterOptions.find(hint => hint.field === control.field)
                            if (option) option.values = values
                            else filterOptions.push({ field: control.field, values, equalityOnly: true })
                        }
                    }
                }
                options.defaults({ ...defaults, ...(filterOptions.length && { filterOptions }) })
            }
            if (!target || target.type === "count" || target.type === "placeholder" || options.tableTotal) return
            options.capture?.({
                projection: transformProjection(target, query, source.engine, projection,
                    field => canUseOutput(source.prepared.schema.preferences.access, query, field, "script", projection)),
                metadata: source.prepared.schema.preferences.revision, snapshot: source.prepared.schema.fileRevision,
                related: !!parent, document, params,
            })
        })
    return { keyType, link }
}

type Authorization = ReturnType<typeof authorizeSelection>

function buildQueryPlan({ params, options, origin }: ReadRequest, { binding, requestedControls }: RequestBinding,
    source: ReadSource, { keyType, link }: Authorization) {
    const { query, row, component, parent } = binding
    const prepared = source.prepared
    if (row) {
        if (!isSelectableRowKey(params.rowKey) || requestedControls || params.orderBy || params.offset !== undefined) {
            invalidParams("行详情需要可准确识别所选记录的主键。")
        }
        if (!keyType ) throw new ServiceError("invalid_input", "行主键不可用。", "workspace_invalid_row_binding")
        const key = keyType === "text" && typeof params.rowKey === "string" ? params.rowKey : parseFilterValue(params.rowKey, keyType, source.engine)
        return queryPlan({
            ...query,
            filters: getFixedRowFilters(query, row),
            limit: 1,
            offset: 0,
        }, "rows", { signal: options.signal, prepared: source.prepared, link, rowIdentity: { field: row.keyField, value: key } })
    }

    if (component.type !== "table" && component.type !== "count") {
        if (params.orderBy || params.offset !== undefined) invalidParams("该组件没有排序或分页参数。")
        const filtered = requestedControls ? {
            ...query, filters: [...query.filters, ...controlFilters(binding.controls, params.controls, source.engine)],
        } : query
        if (component.type === "chart") {
            const time = component.time
            const requested = params.chart ?? (time && query.timeBucket ? { range: time.range, unit: time.unit ?? (time.range ? undefined : "day") } : undefined)
            const chart = component.transforms?.length && requested?.range && !requested.unit
                ? { range: requested.range, unit: "day" as const, anchor: requested.anchor } : requested
            return queryPlan(filtered, "rows", { signal: options.signal, pageInfo: options.pageInfo, prepared, chart, link })
        }
        return queryPlan(filtered, "rows", { signal: options.signal, prepared, link })
    }
    if (component.type === "count" && (params.offset !== undefined || params.orderBy)) invalidParams("统计指标只接受绑定的筛选条件。")
    if (params.orderBy && !query.fields.includes(params.orderBy.field)) invalidParams("只能按当前表格的显示字段排序。")
    const filters = [...query.filters]
    if (requestedControls) filters.push(...controlFilters(binding.controls, params.controls, source.engine))
    if (component.type === "count") return queryPlan({ ...query, filters }, "count", { signal: options.signal, prepared, link })
    if (origin.kind === "saved" && origin.target) {
        // Leave space for the primary key check even when controls add runtime predicates.
        if (parent || filters.length >= WORKSPACE_QUERY_FILTER_LIMIT) unavailable()
        if (origin.target.purpose === "status") {
            return queryPlan({ ...query, filters, offset: 0, limit: 1 }, "rows", {
                signal: options.signal, prepared, rowIdentity: origin.target.identity,
            })
        }
    }
    const page = applyTableOrder({
        ...query, filters, limit: params.table?.pageSize ?? query.limit, offset: params.offset ?? query.offset,
    }, params.table?.sorts?.[0] ?? params.orderBy)
    let constraint: ParentConstraint | undefined
    if (parent) {
        if (!keyType || !params.parent) invalidParams("无法验证父表记录。")
        const dynamic = controlFilters(parent.controls, params.parent.controls, source.engine)
        constraint = {
            query: checkedQuery({ ...parent.query, filters: [...parent.query.filters, ...dynamic] }),
            period: parent.period,
            key: normalizeParentKey(params.parent.key, keyType),
            relationId: parent.rowsFrom.relationId,
            mappingFingerprint: parent.rowsFrom.mappingFingerprint,
        }
    }
    return queryPlan(page, options.tableTotal ? "tableTotal" : "rows", {
        signal: options.signal, pageInfo: options.pageInfo, prepared, parent: constraint, table: params.table, link,
    })
}

export async function prepareComponentQuery(
    sources: WorkspaceSources,
    document: WorkspaceDocument,
    componentId: string,
    params: WorkspaceRuntimeParams,
    options: ComponentReadOptions,
    origin: ComponentOrigin,
) {
    if (origin.kind === "preview" && !origin.snapshot) assertMetricReferences(origin.baseline, document)
    const request = { document, componentId, params, options, origin }
    const resolved = resolveRequest(request)
    const source = await readBindingSource(sources, resolved.binding.query.datasourceId, options.signal)
    const authorization = authorizeSelection(request, resolved, source)
    const plan = buildQueryPlan(request, resolved, source, authorization)
    if (resolved.binding.period) plan.options.period = resolved.binding.period
    const { chart, period, link, parent } = plan.options
    if (chart?.range || period || link?.period || link?.params.chart?.range || parent?.period) {
        const now = new Date()
        plan.options.evaluatedAt = now.getTime()
        if (chart?.range && (chart.range.type !== "fixed" || !chart.unit || isClockUnit(chart.unit) || chart.clip || chart.compare) && options.calendar) {
            options.calendar(chartCalendar(chart, now, { query: plan.query, tables: source.prepared.schema.tables }))
        }
    }
    if (resolved.view?.event === "inspect" && resolved.binding.metricOwner) plan.options.metricOwner = resolved.binding.metricOwner
    return plan
}
