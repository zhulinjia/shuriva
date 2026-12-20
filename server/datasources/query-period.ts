import { calendarStamp, type ActiveInterval } from "../../shared/precise-comparison.js"
import { localDay, resolveTimeRange, usesClock } from "../../shared/calendar-days.js"
import { periodSchema, type Period, type TimeInterval } from "../../shared/schemas/time-range.js"
import { WORKSPACE_QUERY_FILTER_LIMIT, type WorkspaceQuery } from "../../shared/schemas/workspace-query.js"
import type { TableInfo } from "./contracts.js"
import { isDateTime } from "./query-binding.js"
import { invalidParams } from "./filter-values.js"

type Filter = WorkspaceQuery["filters"][number]
export type TimeBoundary = { type: string; instant: Date; precise: boolean; wall?: string; gap?: TimeInterval }
export type TimeBindings = Map<Filter, TimeBoundary>

// Only server-built predicates can use timestamp binding. Keep their identities
// local to this compilation and count them against the same budget as filters.
export function bindPeriod(bounds: TimeBindings, query: WorkspaceQuery, filters: Filter[], input: Period,
    tables: readonly TableInfo[], now: Date, window?: ActiveInterval) {
    const period = periodSchema.safeParse(input).data
    if (!period || query.sql || query.api || query.lookup?.fields.some(f => f.as === period.field) ||
        filters.length + 2 > WORKSPACE_QUERY_FILTER_LIMIT) invalidParams("时段或筛选条件无效。")
    const { field, range } = period
    const type = tables.find(table => table.name === query.table)?.columns.find(c => c.name === field)?.type
    if (!type || !isDateTime(type)) invalidParams("时段需要可用的日期或时间字段。")
    const { start, end } = window ?? resolveTimeRange(range, now)
    const parts = window?.parts
    const gap = parts && parts.length === 2 ? { start: parts[0]!.end, end: parts[1]!.start, timezone: window!.timezone } : undefined
    for (const [operator, ms] of [["gte", start], ["lt", end]] as const) {
        const instant = new Date(window?.wallOnly ? start : ms)
        const wall = window?.wallOnly ? calendarStamp(ms, true) : operator === "lt" ? window?.wallEnd : window?.wallStart
        const filter = { field, operator, value: localDay(instant) }
        const precise = !!wall || usesClock(range) || !!gap || instant.getTime() !== new Date(localDay(instant) + "T00:00:00").getTime()
        bounds.set(filter, { type, instant, precise, wall, gap: operator === "gte" ? gap : undefined })
        filters.push(filter)
    }
}
