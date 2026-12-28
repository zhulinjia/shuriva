import { isClockUnit } from "../../shared/time-grain.js"
import { chartWindow, clockInterval } from "./chart-window.js"
import { bucket, shiftDay, step } from "../../shared/calendar-days.js"
import { chartLinkParamsSchema, querySchema, WORKSPACE_QUERY_FILTER_LIMIT } from "../../shared/schemas/workspace-query.js"
import type { ChartQueryParams, WorkspaceQuery } from "../../shared/schemas/workspace-query.js"
import type { TableQueryParams } from "../../shared/schemas/table-query.js"
import type { ChartLinkConstraint, Datasource, TableInfo } from "./contracts.js"
import { invalidParams, parseFilterValue } from "./filter-values.js"
import { resolveQueryTable } from "./query-binding.js"

// Do calendar arithmetic on the database's bucket labels without applying the server's local time zone.
function bucketRange(value: unknown, chart: ChartQueryParams | undefined, engine: Datasource["engine"], now: Date,
    query: WorkspaceQuery, tables: readonly TableInfo[]) {
    const window = chart && chartWindow(chart, now, { query, tables })
    const unit = window?.unit ?? chart?.unit ?? query.timeAxis?.unit ?? "day"
    const clock = isClockUnit(unit)
    if (typeof value !== "string" || (clock && !/^\d{4}-\d\d-\d\d (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value))) {
        invalidParams("请选择有效的时间分组。")
    }
    const day = clock ? value.slice(0, 10) : value
    parseFilterValue(day, "date", engine)
    if (bucket(value, unit) !== value) invalidParams("所选日期与图表分组粒度不符。")
    let from = value
    let until = step(value, unit)
    // A 5-digit exclusive endpoint is not a portable database date.
    let final = until.startsWith("+")
    const interval = window?.active
    if (interval) {
        if (clock && !clockInterval(interval, value, unit)) invalidParams("所选分组超出了来源图表的时间范围。")
        const { from: first, to } = interval
        const midnight = clock ? " 00:00:00" : ""
        const lower = first + midnight
        if (first > to || day > to || !final && until <= lower) invalidParams("所选分组超出了来源图表的日期范围。")
        if (from < lower) from = lower
        const afterLastDay = shiftDay(to, 1) + midnight
        if (final || until > afterLastDay) {
            until = afterLastDay
            final = false
        }
    }
    if (final) until = "9999-12-31" + (clock ? " 23:59:59" : "")
    return { from, until, final, clock, interval }
}

export function resolveChartLink(
    link: ChartLinkConstraint, target: WorkspaceQuery, source: Datasource, tables: readonly TableInfo[],
    { table, keyed, now = new Date() }: { table?: TableQueryParams; keyed?: boolean; now?: Date } = {},
) {
    const parsed = querySchema.safeParse(link.query)
    const params = chartLinkParamsSchema.safeParse(link.params)
    if (!parsed.success || !params.success || params.data.controls !== undefined) invalidParams("图表选点参数无效。")
    const query = parsed.data
    const { value, chart: window } = params.data
    if (query.table !== target.table || query.datasourceId !== target.datasourceId || query.api || target.api ||
        (window && !query.timeAxis)) {
        invalidParams("图表选点需要同一数据源同一张表的单维度分组。")
    }
    const { dataset } = resolveQueryTable(query, tables, source.engine)
    const group = dataset?.grouping
    if (!group || group.calendar !== !!query.timeAxis ||
        (query.timeAxis && (group.output !== query.timeAxis.as || group.field !== query.timeAxis.field))) {
        invalidParams("图表选点需要单表直接分组或已绑定的日期分组，不支持子查询、HAVING 和 LIMIT。")
    }
    const rules = table?.where?.groups.reduce((count, group) => count + group.rules.length, 0) ?? 0
    const count = target.filters.length + (window?.range || link.period ? 2 : 0) + rules + Number(!!table?.search)
        + query.filters.length + (query.timeAxis ? 2 : 1) + Number(!!keyed)
    if (count > WORKSPACE_QUERY_FILTER_LIMIT) invalidParams("图表选点、固定条件和筛选合计超出限制，请减少条件。")
    const column = tables.find(t => t.name === query.table)?.columns.find(item => item.name === group.field)
    if (!column) invalidParams("图表选点字段不可用。")
    const filters = query.filters.map(filter => {
        if (query.inputs?.includes(filter.field)) return filter
        if (group.calendar || filter.field !== group.output) invalidParams("无法将图表结果筛选还原为明细条件。")
        return { ...filter, field: group.field }
    })
    const range = query.timeAxis ? bucketRange(value, window, source.engine, now, query, tables) : undefined
    return { filters, column, value, range, predicate: group.predicate }
}
