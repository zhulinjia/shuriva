import { chartLinkParamsSchema, querySchema, WORKSPACE_QUERY_FILTER_LIMIT } from "../../shared/schemas/workspace-query.js"
import type { ChartQueryParams, WorkspaceQuery } from "../../shared/schemas/workspace-query.js"
import type { TableQueryParams } from "../../shared/schemas/table-query.js"
import type { ChartLinkConstraint, Datasource, TableInfo } from "./contracts.js"
import { invalidParams, parseFilterValue } from "./filter-values.js"
import { resolveQueryTable } from "./query-binding.js"

// Do calendar arithmetic on the database's bucket labels without applying the server's local time zone.
function bucketRange(value: unknown, chart: ChartQueryParams | undefined, engine: Datasource["engine"]) {
    const unit = chart?.unit ?? "day"
    const hourly = unit === "hour"
    if (typeof value !== "string" || (hourly && !/^\d{4}-\d\d-\d\d (?:[01]\d|2[0-3]):00:00$/.test(value))) {
        invalidParams("请选择有效的时间分组。")
    }
    const day = hourly ? value.slice(0, 10) : value
    parseFilterValue(day, "date", engine)
    const end = new Date(hourly ? value.replace(" ", "T") + "Z" : day)
    if (unit === "week" && end.getUTCDay() !== 1 ||
        (unit === "month" || unit === "quarter" || unit === "year") && end.getUTCDate() !== 1 ||
        unit === "quarter" && end.getUTCMonth() % 3 !== 0 || unit === "year" && end.getUTCMonth() !== 0) {
        invalidParams("所选日期与图表分组粒度不符。")
    }
    if (hourly) end.setUTCHours(end.getUTCHours() + 1)
    else if (unit === "day" || unit === "week") end.setUTCDate(end.getUTCDate() + (unit === "week" ? 7 : 1))
    else end.setUTCMonth(end.getUTCMonth() + (unit === "month" ? 1 : unit === "quarter" ? 3 : 12))

    let from = value
    if (chart?.from && chart.to) {
        if (day > chart.to || end.getTime() <= Date.parse(chart.from)) invalidParams("所选分组超出了来源图表的日期范围。")
        if (day < chart.from) from = chart.from
        const afterLastDay = Date.parse(chart.to) + 86_400_000
        if (end.getTime() > afterLastDay) end.setTime(afterLastDay)
    }
    // A 5-digit exclusive endpoint is not a portable database date.
    const final = end.getUTCFullYear() > 9999
    const until = final ? "9999-12-31" + (hourly ? " 23:00:00" : "") : end.toISOString().slice(0, hourly ? 19 : 10).replace("T", " ")
    return { from, until, final, hourly }
}

export function resolveChartLink(
    link: ChartLinkConstraint, target: WorkspaceQuery, source: Datasource, tables: readonly TableInfo[],
    { chart, table, keyed }: { chart?: ChartQueryParams; table?: TableQueryParams; keyed?: boolean } = {},
) {
    const parsed = querySchema.safeParse(link.query)
    const params = chartLinkParamsSchema.safeParse(link.params)
    if (!parsed.success || !params.success || params.data.controls !== undefined) invalidParams("图表选点参数无效。")
    const query = parsed.data
    const { value, chart: window } = params.data
    if (query.table !== target.table || query.datasourceId !== target.datasourceId || query.sql || target.sql || query.lookup || target.lookup ||
        query.groupBy?.length !== 1 || query.having?.length || (window && !query.timeBucket)) {
        invalidParams("图表选点需要同一数据源同一张表的单维度分组。")
    }
    const { inputTable } = resolveQueryTable(query, tables, source.engine)
    const rules = table?.where?.groups.reduce((count, group) => count + group.rules.length, 0) ?? 0
    const count = target.filters.length + (chart?.from ? 2 : 0) + rules + Number(!!table?.search)
        + query.filters.length + (query.timeBucket ? 2 : 1) + Number(!!keyed)
    if (count > WORKSPACE_QUERY_FILTER_LIMIT) invalidParams("图表选点、固定条件和筛选合计超出限制，请减少条件。")
    const field = query.timeBucket?.field ?? query.groupBy[0]!
    const column = inputTable.columns.find((item) => item.name === field)
    if (!column) invalidParams("图表选点字段不可用。")
    const range = query.timeBucket ? bucketRange(value, window, source.engine) : undefined
    return { filters: query.filters, column, value, range }
}
