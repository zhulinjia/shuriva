import { bucket, calendarInterval, formatTimeInterval, intersectIntervals, localDay, localTimestamp, resolveTimeRange, step, usesClock } from "../../shared/calendar-days.js"
import { alignedBuckets, calendarStamp, timeBuckets, type ActiveInterval, type AlignedBucket } from "../../shared/precise-comparison.js"
import { adaptiveUnit, chartTimeUnits, grainSeconds, MAX_TIME_BUCKETS, isClockClip, isClockUnit, type ClockUnit } from "../../shared/time-grain.js"
import type { CalendarBounds } from "../../shared/schemas/time-range.js"
import type { ChartQueryParams, WorkspaceQuery } from "../../shared/schemas/workspace-query.js"
import type { TableInfo } from "./contracts.js"
import { invalidParams } from "./filter-values.js"

type Source = { query: WorkspaceQuery; tables: readonly TableInfo[]; paged?: boolean }

function resolveUnit(chart: ChartQueryParams, active: ActiveInterval, source?: Source) {
    if (chart.unit) return chart.unit
    const type = source?.tables.find(t => t.name === source.query.table)?.columns.find(c => c.name === source.query.timeAxis?.field)?.type
    const limit = source && !source.paged ? Math.min(source.query.limit, MAX_TIME_BUCKETS) : MAX_TIME_BUCKETS
    const span = (active.parts ?? [active]).reduce((total, part) => total + part.end - part.start, 0)
    const choice = adaptiveUnit(span, chart.targetPoints, limit, /^date\b/i.test(type?.trim() ?? ""))
    // A partial first and last unit can add a point. Count true civil
    // boundaries before applying the SQL limit, never truncate to fit.
    for (const unit of chartTimeUnits.slice(chartTimeUnits.indexOf(choice))) {
        const slots = timeBuckets(active, unit)
        if (slots && new Set(slots.map(slot => slot.key)).size <= limit) return unit
    }
    return "year"
}

type Window = ActiveInterval & { from: string; to: string }

// Explicit unzoned records can name a skipped wall time. Use UTC arithmetic
// for their labels only. There is no corresponding interval of instants.
function wallClip(root: ActiveInterval, key: string, unit: ClockUnit): Window | undefined {
    const before = calendarStamp(root.start, root.wallOnly)
    const after = calendarStamp(root.end, root.wallOnly)
    const from = key + ".000"
    const until = step(key, unit) + ".000"
    const lower = before > from ? before : from
    const upper = after < until ? after : until
    if (lower >= upper) return
    const parse = (value: string) => Date.parse(value.replace(" ", "T") + "Z")
    return { start: parse(lower), end: parse(upper), timezone: "UTC", wallOnly: true, from: key.slice(0, 10), to: key.slice(0, 10) }
}

export function clockInterval(root: ActiveInterval, key: string, unit: ClockUnit): Window | undefined {
    if (bucket(key, unit) !== key) invalidParams("所选时间与图表粒度不符。")
    const start = Date.parse(key.replace(" ", "T"))
    const next = step(key, unit)
    const end = Date.parse(next.replace(" ", "T"))
    if (!Number.isFinite(start) || !Number.isFinite(end)) return
    if (root.wallOnly || bucket(localTimestamp(new Date(start)), unit) !== key) return wallClip(root, key, unit)
    // A skipped wall hour belongs to neither adjacent bucket. Clip the
    // unzoned upper bound independently from the real transition instant.
    function clipOccurrence(begin: number, until: number): Window | undefined {
        const part = intersectIntervals(root, calendarInterval(begin, until, root.timezone))
        if (!part) return
        const wallStart = part.start === begin && calendarStamp(begin).slice(0, 19) !== key &&
            calendarStamp(root.start) <= key + ".000" ? key + ".000" : undefined
        const wallEnd = part.end === until && calendarStamp(until).slice(0, 19) !== next ? next + ".000" : undefined
        return { ...part, wallStart, wallEnd }
    }
    if (grainSeconds(unit) >= 3600) return clipOccurrence(start, end)
    // A minute before a backwards transition can end one hour later by
    // wall-clock arithmetic. Resolve each actual occurrence independently.
    const offset = (ms: number) => new Date(ms).getTimezoneOffset()
    const other = start + (offset(start + 86400_000) - offset(start)) * 60_000
    const occurrences = other > start && localTimestamp(new Date(other)).slice(0, 19) === key ? [start, other] : [start]
    const parts = occurrences.flatMap(ms => {
        const clipped = clipOccurrence(ms, ms + grainSeconds(unit) * 1000)
        return clipped ? [clipped] : []
    })
    if (parts.length < 2) return parts[0]
    return { ...calendarInterval(parts[0]!.start, parts[1]!.end, root.timezone), parts }
}

export function chartWindow(chart: ChartQueryParams, now: Date, source?: Source) {
    if (!chart.range) return
    const anchor = chart.anchor ?? now.getTime()
    const root = resolveTimeRange(chart.range, new Date(anchor))
    const { clip } = chart
    const active: Window | undefined = !clip ? root : isClockClip(clip) ? clockInterval(root, clip.key, clip.unit)
        : intersectIntervals(root, resolveTimeRange({ type: "fixed", ...clip }, now))
    if (!active) invalidParams("所选日期与图表时段没有交集。")
    const unit = resolveUnit(chart, active, source)
    const comparison = chart.compare && alignedBuckets(chart.range, root, active, unit, chart.compare)
    if (chart.compare && !comparison) invalidParams("所选时段无法完整对齐，请缩小区间或调整粒度。")
    return { anchor, unit, active, interval: comparison?.interval ?? active, slots: comparison?.slots }
}

function matchedLabels(slots: AlignedBucket[], timezone: string) {
    const labels = new Map<string, string>()
    for (const slot of slots) {
        const period = formatTimeInterval({ ...slot, timezone })
        const prior = labels.get(slot.key)
        labels.set(slot.key, prior ? prior + "、" + period : period)
    }
    return Array.from(labels, ([key, period]) => ({ key, period }))
}

export function readCalendar(chart: ChartQueryParams | undefined, now: Date, source: Source) {
    if (chart?.range && (chart.range.type !== "fixed" || !chart.unit || isClockUnit(chart.unit) || chart.clip || chart.compare)) {
        return chartCalendar(chart, now, source)
    }
}

export function chartCalendar(chart: ChartQueryParams, now: Date, source?: Source): CalendarBounds {
    const resolved = chartWindow(chart, now, source)
    if (!resolved || !chart.range) invalidParams("缺少图表时段。")
    const { anchor, unit, active, slots } = resolved
    const { start, end, from, to, timezone } = active
    const days = { from, to, today: localDay(now), unit }
    const clock = isClockUnit(unit)
    const precise = usesClock(chart.range) || isClockClip(chart.clip) || !!chart.compare
    if (!clock && !precise) return chart.unit ? days : { ...days, anchor }
    const key = (ms: number) => bucket(calendarStamp(ms, active.wallOnly), unit)
    const axis = clock ? timeBuckets(active, unit) : undefined
    const keys = axis && [...new Set(axis.map(item => item.key))].sort()
    return {
        ...days, anchor, interval: { start, end, timezone, ...(active.wallOnly && { wallOnly: true }) },
        firstKey: keys?.[0] ?? key(start), lastKey: keys?.at(-1) ?? key(end - 1),
        ...(keys && { keys }),
        ...(slots && { matches: matchedLabels(slots, resolved.interval.timezone) }),
    }
}
