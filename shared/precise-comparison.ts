import { grainSeconds, isClockUnit } from "./time-grain.js"
import { bucket, calendarInterval, localDay, localTimestamp, shiftDay, step, usesClock } from "./calendar-days.js"
import { priorWeek } from "./calendar-comparison.js"
import { MAX_TIME_BUCKETS, type TimeInterval, type TimeRange } from "./schemas/time-range.js"
import type { ChartTimeUnit } from "./schemas/workspace-query.js"

// One local clock label can have two disjoint occurrences at a fall-back.
export type ActiveInterval = TimeInterval & {
    parts?: TimeInterval[]
    wallStart?: string
    wallEnd?: string
}

export function calendarStamp(ms: number, wallOnly = false) {
    return wallOnly ? new Date(ms).toISOString().slice(0, -1).replace("T", " ") : localTimestamp(new Date(ms))
}
export type AlignedBucket = { key: string; start: number; end: number }
type Mode = "previous" | "year"

// Work in source calendar labels when moving a civil period. An absent date
// has no corresponding observation. In particular, do not count Feb 28 twice.
function civilShift(ms: number, unit: ChartTimeUnit, isoWeek: boolean, edge: "start" | "last" | "cutoff" = "start", distance = 1, wallOnly = false) {
    const local = calendarStamp(ms, wallOnly)
    const date = local.slice(0, 10)
    const day = isoWeek ? priorWeek(date) : step(date, unit, -distance)
    if (!day) return
    // A missing 29th/30th/31st is zero-width. Larger groups retain the
    // preceding days. An explicit to-date cutoff clamps to the last day.
    if (edge !== "cutoff" && !isoWeek && unit !== "week" && unit !== "day" && day.slice(8) !== date.slice(8)) {
        return Date.parse(shiftDay(day, 1) + "T00:00:00") - Number(edge === "last")
    }
    const shifted = new Date(day + "T" + local.slice(11))
    if (localTimestamp(shifted).slice(11) !== local.slice(11)) return
    return shifted.getTime()
}

function shiftedBucket(start: number, end: number, key: string, unit: ChartTimeUnit,
    range: TimeRange, mode: Mode, root: TimeInterval, wallOnly = false): AlignedBucket | undefined {
    if (mode === "previous" && !usesClock(range)) {
        const first = localDay(new Date(root.start))
        const last = localDay(new Date(root.end - 1))
        const days = (Date.parse(last) - Date.parse(first)) / 86400_000 + 1
        const prior = civilShift(start, "day", false, "start", days, wallOnly)
        const until = civilShift(end - 1, "day", false, "last", days, wallOnly)
        if (prior !== undefined && until !== undefined && prior <= until) return { key, start: prior, end: until + 1 }
        return
    }
    if (mode === "previous" && range.type === "rolling") {
        const span = root.end - root.start
        const previous = (value: number) => wallOnly ? Date.parse(calendarStamp(value - span, true).replace(" ", "T")) : value - span
        return { key, start: previous(start), end: previous(end - 1) + 1 }
    }
    const priorUnit = mode === "previous" && range.type === "calendar" ? range.unit : "year"
    const weekly = mode === "year" && unit === "week"
    const from = civilShift(start, priorUnit, weekly, "start", 1, wallOnly)
    if (from === undefined) return
    // Move the last included millisecond, not the following midnight. This
    // keeps an ordinary Feb 28 a single day when the prior year was a leap year.
    const last = civilShift(end - 1, priorUnit, weekly, "last", 1, wallOnly)
    let until = last === undefined ? undefined : last + 1
    if (unit !== "day" && !isClockUnit(unit) && unit !== "week") {
        const boundary = new Date(end)
        if (boundary.getTime() === Date.parse(bucket(localDay(boundary), unit) + "T00:00:00")) {
            until = civilShift(end, priorUnit, weekly)
        }
    }
    if (until !== undefined && from < until) return { key, start: from, end: until }
}

// The time axis and the baseline must use the same real local calendar.
export function timeBuckets(active: ActiveInterval, unit: ChartTimeUnit) {
    const result: AlignedBucket[] = []
    for (const part of active.parts ?? [active]) {
        if (!appendBuckets(result, part, unit)) return
    }
    return result
}

function appendBuckets(result: AlignedBucket[], active: ActiveInterval, unit: ChartTimeUnit) {
    let start = active.start
    while (start < active.end) {
        if (result.length >= MAX_TIME_BUCKETS) return
        const key = bucket(calendarStamp(start, active.wallOnly), unit)
        const next = step(key, unit)
        // In a repeated hour parsing a wall label alone chooses its first
        // occurrence. Retain the offset of the actual instant for short steps.
        const boundary = active.wallOnly ? Date.parse(next.replace(" ", "T") + "Z") : isClockUnit(unit)
            ? grainSeconds(unit) < 3600
                ? Date.parse(next.replace(" ", "T") + "Z") + new Date(start).getTimezoneOffset() * 60_000
                : Date.parse(next.replace(" ", "T"))
            : Date.parse(next + "T00:00:00")
        if (!Number.isFinite(boundary) || boundary <= start) return
        const end = Math.min(active.end, boundary)
        result.push({ key, start, end })
        start = end
    }
    return true
}

// Partition the original chart first, then shift the *actual* pieces. A
// 90-minute window may cross three real clock hours in either direction.
export function alignedBuckets(range: TimeRange, root: TimeInterval, active: ActiveInterval, unit: ChartTimeUnit, mode: Mode) {
    const slots: AlignedBucket[] = []
    const priorUnit = mode === "previous" && range.type === "calendar" ? range.unit : "year"
    const cutoff = range.type === "calendar" && range.toDate
        ? civilShift(root.end, priorUnit, mode === "year" && unit === "week", "cutoff") : undefined
    const buckets = timeBuckets(active, unit)
    if (!buckets) return
    const matched = new Set<string>()
    for (const { start, end, key } of buckets) {
        // A repeated wall key has just one civil counterpart. A rolling
        // comparison instead maps both elapsed spans before aggregation.
        if (matched.has(key) && (mode === "year" || !usesClock(range) || range.type !== "rolling")) continue
        matched.add(key)
        const shifted = shiftedBucket(start, end, key, unit, range, mode, root, active.wallOnly)
        if (shifted && cutoff !== undefined) shifted.end = Math.min(shifted.end, cutoff)
        if (shifted && shifted.start < shifted.end) {
            const last = slots.at(-1)
            if (last && last.end > shifted.start) return
            slots.push(shifted)
        }
    }
    const first = slots[0]
    const last = slots.at(-1)
    const interval = calendarInterval(first?.start ?? active.start, last?.end ?? active.start, root.timezone)
    return { slots, interval }
}
