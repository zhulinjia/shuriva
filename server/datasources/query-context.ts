import { ServiceError } from "../errors.js"
import { canRead, fieldPolicy, type SourceAccess } from "../../shared/schemas/source-access.js"
import { allowField, canUseOutput, guardJoin, guardRead, policyTable, restricted } from "./access-policy.js"
import { querySchema, WORKSPACE_QUERY_FILTER_LIMIT, workspaceRowKeySchema } from "../../shared/schemas/workspace.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { chartQueryParamsSchema, type ChartQueryParams } from "../../shared/schemas/workspace-query.js"
import type { TableQueryParams } from "../../shared/schemas/table-query.js"
import { allExportFields, type ExportRead } from "./contracts.js"
import type { ChartLinkConstraint, Datasource, ParentConstraint, QueryResultMode, RowIdentity, TableInfo } from "./contracts.js"
import { resolveChartLink } from "./chart-link.js"
import { sqlDialect } from "./dialects/sql.js"
import { invalidParams } from "./filter-values.js"
import { resolveQueryTable } from "./query-binding.js"
import type { QueryRelation } from "./query-relations.js"
import { resolveParentConstraint } from "./related-rows.js"
import { validateTableQuery } from "./table-query.js"

export type QueryOptions = ExportRead & {
    pageInfo?: boolean; rowIdentity?: RowIdentity; parent?: ParentConstraint; table?: TableQueryParams;
    chart?: ChartQueryParams; link?: ChartLinkConstraint; access?: SourceAccess
    inspect?: (visible: boolean) => void
}

export function validateChartQuery(input: ChartQueryParams, query: WorkspaceQuery) {
    const parsed = chartQueryParamsSchema.safeParse(input)
    if (!parsed.success || !query.timeBucket) invalidParams("图表时间范围或分组无效。")
    if (parsed.data.from && query.filters.length + 2 > WORKSPACE_QUERY_FILTER_LIMIT) {
        invalidParams("固定条件和日期区间超出查询限制，请减少筛选条件。")
    }
    return parsed.data
}

function validateRequest(source: Datasource, input: WorkspaceQuery, resultMode: QueryResultMode, params: QueryOptions) {
    const {
        pageInfo = false, rowIdentity, parent, table: tableParams, chart: chartParams, link,
    } = params
    const parsed = querySchema.safeParse(input)
    if (!parsed.success) invalidParams("查询格式或分页参数无效。")
    const query = parsed.data
    if (query.metricId || link?.query.metricId || parent?.query.metricId) invalidParams("指标需要先核对定义和授权。")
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
    const options = tableParams === undefined ? undefined : validateTableQuery(tableParams, query)
    if (link !== undefined && parent) invalidParams("关联列表不接受图表选点。")
    if ((query.sql && (link || parent || rowIdentity)) || link?.query.sql || parent?.query.sql) invalidParams("SQL 结果不支持原表行绑定。")
    if (parent !== undefined && (rowIdentity || resultMode === "count")) invalidParams("关联列表不能用于行详情或计数卡。")
    return { query, options, chart }
}

type Projection = ReturnType<typeof resolveQueryTable>
type Selection = ReturnType<typeof resolveChartLink>
type Related = ReturnType<typeof resolveParentConstraint>

function checkSelection(access: SourceAccess, table: string, selection: Selection) {
    const policy = policyTable(access, table)
    allowField(policy, selection.column.name, "filter")
    for (const filter of selection.filters) allowField(policy, filter.field, "filter")
}

function authorize(query: WorkspaceQuery, projection: Projection, options: TableQueryParams | undefined,
    { access, rowIdentity, link, parent }: QueryOptions, related?: Related, linked?: Selection) {
    if (!access || projection.dataset) return
    const masks = guardRead(access, query, projection.relation, options)
    if (rowIdentity) allowField(policyTable(access, query.table), rowIdentity.field, "filter")
    if (link) guardRead(access, link.query)
    if (linked) checkSelection(access, query.table, linked)
    if (parent && related) {
        guardRead(access, parent.query)
        const { parentTable, childField, keyField } = related.relation
        guardJoin(access, query.table, childField, parentTable, keyField)
    }
    return masks
}

function visibleTemplate(query: WorkspaceQuery, { table, dataset, relation }: Projection,
    { parent, link, access }: QueryOptions, related?: Related) {
    // Resolve physical dependencies before projecting away joins, subqueries or COUNT(*) inputs.
    const dependencies = new Set(dataset?.dependencies.keys() ?? [table.name])
    if (relation) dependencies.add(relation.toTable)
    if (related) dependencies.add(related.relation.parentTable)
    if (parent) dependencies.add(parent.query.table)
    if (link) dependencies.add(link.query.table)
    const protectedRows = [...dependencies].some(name => policyTable(access, name)?.row)
    const aggregateOnly = query.aggregates?.some(({ field }) => {
        const lookup = query.lookup?.fields.find(item => item.as === field)
        const policy = policyTable(access, lookup && relation ? relation.toTable : table.name)
        return !canRead(policy, fieldPolicy(policy, lookup?.field ?? field))
    })
    return !protectedRows && !aggregateOnly
}

function validateRowIdentity(query: WorkspaceQuery, inputTable: Projection["inputTable"], derived: boolean, rowIdentity: RowIdentity) {
    const keys = inputTable.columns.filter((column) => column.primaryKeyPosition)
    if (derived || query.filters.length >= WORKSPACE_QUERY_FILTER_LIMIT || !workspaceRowKeySchema.safeParse(rowIdentity.value).success ||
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
    const { query, options, chart } = validateRequest(source, input, resultMode, params)
    const linked = link === undefined ? undefined : resolveChartLink(link, query, source, tables, { chart, table: options, keyed: !!rowIdentity })
    const dialect = sqlDialect(source)
    // A connection's private PostgreSQL schema is never part of the display template.
    if (inspect) dialect.qualifier = ""
    const projection = resolveQueryTable(query, tables, source.engine, relations, undefined, dialect.qualifier, access)
    const { table, inputTable, outputTable, relation, grouped, dataset } = projection
    const derived = grouped || !!query.distinct
    const related = parent === undefined ? undefined : resolveParentConstraint(source, query, tables, relations, parent)
    const masks = authorize(query, projection, options, params, related, linked)
    const exportFields = params[allExportFields]
    if (exportFields) {
        if (resultMode !== "rows" || rowIdentity || chart || inspect || !exportFields.length ||
            policyTable(access, query.table)?.export === false || (parent && policyTable(access, parent.query.table)?.export === false) ||
            exportFields.some(field => !query.fields.includes(field) || !canUseOutput(access, query, field, "export", projection))) restricted()
    }
    if (rowIdentity) validateRowIdentity(query, inputTable, derived, rowIdentity)
    const visible = !!inspect && !masks?.size && visibleTemplate(query, projection, params, related)
    return {
        engine: source.engine, tables, rowIdentity, query, dialect, visible, table, outputTable,
        relation, grouped, dataset, masks, linked, related, derived, options, chart, access, exportFields,
    }
}
