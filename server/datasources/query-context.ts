import { ServiceError } from "../errors.js"
import { type SourceAccess } from "../../shared/schemas/source-access.js"
import { allowField, canUseOutput, guardJoin, policyTable, restricted } from "./access-policy.js"
import { querySchema, WORKSPACE_QUERY_FILTER_LIMIT, workspaceRowKeySchema } from "../../shared/schemas/workspace.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { chartQueryParamsSchema, type ChartQueryParams } from "../../shared/schemas/workspace-query.js"
import type { Period } from "../../shared/schemas/time-range.js"
import { chartWindow } from "./chart-window.js"
import { bindPeriod, type TimeBindings } from "./query-period.js"
import type { TableQueryParams } from "../../shared/schemas/table-query.js"
import { allExportFields, probeOutput, type ExportRead, type ProbeRead } from "./contracts.js"
import type { ChartLinkConstraint, Datasource, ParentConstraint, QueryResultMode, RowIdentity, TableInfo } from "./contracts.js"
import { resolveChartLink } from "./chart-link.js"
import { sqlDialect } from "./dialects/sql.js"
import { invalidParams } from "./filter-values.js"
import { resolveQueryTable } from "./query-binding.js"
import type { QueryRelation } from "./query-relations.js"
import { resolveParentConstraint } from "./related-rows.js"
import { validateTableQuery } from "./table-query.js"

export type QueryOptions = ExportRead & ProbeRead & {
    pageInfo?: boolean; rowIdentity?: RowIdentity; parent?: ParentConstraint; table?: TableQueryParams;
    chart?: ChartQueryParams; link?: ChartLinkConstraint; access?: SourceAccess
    scopeOwner?: WorkspaceQuery
    period?: Period
    evaluatedAt?: number
    inspect?: (visible: boolean) => void
}

export function validateChartQuery(input: ChartQueryParams, query: WorkspaceQuery) {
    const parsed = chartQueryParamsSchema.safeParse(input)
    if (!parsed.success || !query.timeAxis) invalidParams("图表时间范围或分组无效。")
    if (parsed.data.range && query.filters.length + 2 > WORKSPACE_QUERY_FILTER_LIMIT) {
        invalidParams("固定条件和日期区间超出查询限制，请减少筛选条件。")
    }
    return parsed.data
}

function checkedQuery(input: WorkspaceQuery) {
    const parsed = querySchema.safeParse(input)
    if (!parsed.success) invalidParams("查询格式或分页参数无效。")
    return parsed.data
}

function validateRequest(source: Datasource, input: WorkspaceQuery, resultMode: QueryResultMode, params: QueryOptions,
    tables: readonly TableInfo[], now: Date) {
    const {
        pageInfo = false, rowIdentity, parent, table: tableParams, chart: chartParams, link,
    } = params
    const query = checkedQuery(input)
    const bounds: TimeBindings = new Map()
    if (query.api || parent?.query.api || link?.query.api) {
        throw new ServiceError("forbidden", "接口绑定不能参与数据库查询。")
    }
    if (query.datasourceId !== source.id) throw new ServiceError("invalid_input", "查询与数据源绑定不符。", "workspace_datasource_mismatch")
    if (resultMode !== "rows" && resultMode !== "count" && resultMode !== "tableTotal") invalidParams("查询结果类型无效。")
    if (resultMode === "tableTotal" && (rowIdentity || pageInfo)) invalidParams("表格总数不能用于行操作或读取分页记录。")
    if (tableParams !== undefined && (rowIdentity || resultMode === "count")) invalidParams("表格查询选项只能用于记录列表。")
    if (chartParams !== undefined && (resultMode !== "rows" || rowIdentity || parent || tableParams !== undefined)) {
        invalidParams("图表查询选项只能用于时间图表。")
    }
    const chart = chartParams === undefined ? undefined : validateChartQuery(chartParams, query)
    // A drill-down can narrow its owner's scope, never replace it.
    if (params.period) {
        bindPeriod(bounds, query, query.filters, params.period, tables, now)
        // Paged results, totals and exports must keep the same bins even
        // when a reader requests a different page size.
        const bucket = query.timeAxis
        if (bucket && !bucket.unit && !chart && params.period.field === bucket.field) {
            const range = params.period.range
            bucket.unit = chartWindow({ range }, now, { query, tables, paged: true })?.unit
        }
    }
    const window = chart && chartWindow(chart, now, { query, tables })
    if (chart?.range && query.timeAxis) {
        bindPeriod(bounds, query, query.filters, { field: query.timeAxis.field, range: chart.range }, tables, now, window?.interval)
    }
    const options = tableParams === undefined ? undefined : validateTableQuery(tableParams, query)
    if (link !== undefined && parent) invalidParams("关联列表不接受图表选点。")
    if (parent !== undefined && (rowIdentity || resultMode === "count")) invalidParams("关联列表不能用于行详情或计数卡。")
    return { query, options, chart: window ? { ...chart, unit: window.unit } : chart, bounds, alignment: window?.slots }
}

type Selection = ReturnType<typeof resolveChartLink>
type Related = ReturnType<typeof resolveParentConstraint>

function checkSelection(access: SourceAccess, table: string, selection: Selection) {
    const policy = policyTable(access, table)
    allowField(policy, selection.column.name)
    for (const filter of selection.filters) allowField(policy, filter.field)
}

function authorize(query: WorkspaceQuery, { access, rowIdentity, link, parent }: QueryOptions, related?: Related, linked?: Selection) {
    if (!access) return
    if (rowIdentity) allowField(policyTable(access, query.table), rowIdentity.field)
    if (link && linked) checkSelection(access, query.table, linked)
    if (parent && related) {
        const { parentTable, childField, keyField } = related.relation
        guardJoin(access, query.table, childField, parentTable, keyField)
    }
}

function validateRowIdentity(query: WorkspaceQuery, inputTable: TableInfo, rowIdentity: RowIdentity) {
    const keys = inputTable.columns.filter((column) => column.primaryKeyPosition)
    if (query.identity !== rowIdentity.field || query.filters.length >= WORKSPACE_QUERY_FILTER_LIMIT || !workspaceRowKeySchema.safeParse(rowIdentity.value).success ||
        keys.length !== 1 || keys[0]?.name !== rowIdentity.field || keys[0].primaryKeyPosition !== 1 || keys[0].nullable === true) {
        invalidParams("行详情的主键条件无效。")
    }
}

// Validate the query and all related sources before constructing SQL or exposing a template.
export function resolveQueryContext(
    source: Datasource,
    input: WorkspaceQuery,
    tables: readonly TableInfo[],
    resultMode: QueryResultMode = "rows",
    relations: readonly QueryRelation[] = [],
    params: QueryOptions,
) {
    const { parent, link, access, inspect, rowIdentity } = params
    const now = new Date(params.evaluatedAt ?? Date.now())
    const { query, options, chart, bounds, alignment } = validateRequest(source, input, resultMode, params, tables, now)
    const linked = link === undefined ? undefined : resolveChartLink(link, query, source, tables, { table: options, keyed: !!rowIdentity, now })
    const dialect = sqlDialect(source)
    // A connection's private PostgreSQL schema is never part of the display template.
    if (inspect) dialect.qualifier = ""
    if (link && linked) {
        const time = link.params.chart?.range
        const period = time && link.query.timeAxis ? { field: link.query.timeAxis.field, range: time } : link.period
        if (period) bindPeriod(bounds, link.query, linked.filters, period, tables, now, linked.range?.interval)
    }
    if (link) resolveQueryTable(link.query, tables, source.engine, relations, dialect.qualifier, access)
    const related = parent === undefined ? undefined : resolveParentConstraint(source, query, tables, relations, parent)
    if (parent?.period && related) {
        bindPeriod(bounds, parent.query, related.filters, parent.period, tables, now)
        if (access) allowField(policyTable(access, parent.query.table), parent.period.field)
    }
    authorize(query, params, related, linked)
    const base = tables.find(t => t.name === query.table)
    if (!base) invalidParams("查询源表不可用。")
    const projection = resolveQueryTable({ ...query, filters: query.filters.filter(f => !bounds.has(f)) }, tables, source.engine, relations, dialect.qualifier, access)
    const { inputTable, outputTable, dataset, table } = projection
    const owner = params.scopeOwner === undefined ? undefined : checkedQuery(params.scopeOwner)
    if (owner && (owner.api || owner.datasourceId !== query.datasourceId || owner.table !== query.table)) invalidParams("明细和来源必须绑定同一张表。")
    const inspection = owner && resolveQueryTable(owner, tables, source.engine, relations, dialect.qualifier, access).dataset?.inspection
    if (owner && !inspection) invalidParams("无法准确还原明细范围，请使用单表直接投影或单行聚合。")
    if (related && (!dataset?.inspection || dataset.annotations || query.fields.some(name => dataset.origins.get(name)?.field !== name))) {
        invalidParams("关联列表需要单表原始投影，不能截断或重命名关联字段。")
    }
    if (!dataset) invalidParams("请提供只读 SQL。")
    const exportFields = params[allExportFields]
    const sampled = params[probeOutput]
    if (sampled !== undefined) {
        const origin = dataset.origins.get(sampled)
        if (!access || resultMode !== "rows" || exportFields || !dataset.inspection || !origin || origin.table !== query.table ||
            !allowField(policyTable(access, origin.table), origin.field).allowAiValues) restricted()
    }
    if (exportFields) {
        if (resultMode !== "rows" || rowIdentity || chart || inspect || !exportFields.length ||
            exportFields.some(field => !query.fields.includes(field) || !canUseOutput(access, query, field, projection))) restricted()
    }
    if (rowIdentity) validateRowIdentity(query, table, rowIdentity)
    const visible = !!inspect
    return {
        engine: source.engine, tables, rowIdentity, query, dialect, visible, table, inputTable, outputTable,
        inspection, dataset, linked, related, options, chart, bounds, alignment, access, exportFields, base, relations, parent, source,
    }
}
