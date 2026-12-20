import type { ChartTime } from "../../../../shared/schemas/workspace-blocks/chart.js"
import type { ChartQueryParams } from "../../../../shared/schemas/workspace-query.js"
import type { CalendarBounds } from "../../../../shared/schemas/time-range.js"
import { bucket, formatTimeInterval, shiftDay, step, usesClock } from "../../../../shared/calendar-days.js"
import { MAX_TIME_BUCKETS, clockUnits, finer, grainSeconds, isClockClip, isClockUnit } from "../../../../shared/time-grain.js"
export { bucket, shiftDay, step, usesClock } from "../../../../shared/calendar-days.js"
export { finer, grainLabels as units } from "../../../../shared/time-grain.js"

export type ChartViewTime = ChartTime & Pick<ChartQueryParams, "anchor" | "clip">
export type Unit = NonNullable<ChartTime["unit"]>
export type CalendarWindow = { unit: Unit } & Partial<Omit<CalendarBounds, "today" | "matches">>

export function defaultTime(time: ChartTime | undefined, base?: Unit): ChartTime {
    return time ?? (base && base !== "day" ? { unit: base } : {})
}

// A saved chart retains the user's intent. The server owns the effective
// unit, local labels and range of this particular execution.
export function interval(time: ChartTime, calendar?: CalendarBounds, historicalUnit?: Unit): CalendarWindow {
    const unit = calendar?.unit ?? historicalUnit ?? time.unit ?? "day"
    if (calendar && time.range) {
        const { from, to, firstKey, lastKey, keys, anchor, interval } = calendar
        return { unit, from, to, firstKey, lastKey, keys, anchor, interval }
    }
    if (time.range?.type === "fixed") return { unit, from: time.range.from, to: time.range.to }
    return { unit }
}

export function preciseWindow(time: ChartViewTime) {
    return !!time.range && (usesClock(time.range) || isClockClip(time.clip))
}

export function pinTime(time: ChartViewTime, window?: CalendarWindow): ChartViewTime {
    return window?.anchor !== undefined && time.range ? { ...time, anchor: window.anchor } : time
}

export function chartRequest(time: ChartViewTime, targetPoints?: number): ChartQueryParams {
    const { range, anchor, clip } = time
    const unit = time.unit ?? (range ? undefined : "day")
    return { range, ...(unit ? { unit } : targetPoints && { targetPoints }),
        ...(anchor !== undefined && { anchor }), ...(clip && { clip }) }
}

// A linked point and its baseline keep the exact grouping, independent of
// the receiving panel's size. Do not turn "automatic" into a manual setting.
export function displayedRequest(time: ChartViewTime, window?: CalendarWindow): ChartQueryParams {
    if (!window) return chartRequest(time)
    const { unit, from, to } = window
    if (window.anchor !== undefined && from && to && !preciseWindow(time) && !isClockUnit(unit)) {
        return { unit, range: { type: "fixed", from, to } }
    }
    return chartRequest({ ...pinTime(time, window), unit })
}

export function drillWindow(window: CalendarWindow, key: string, time?: ChartViewTime): ChartViewTime | undefined {
    const unit = finer[window.unit]
    if (!unit || !key || key.startsWith("9999-")) return
    // A manual regroup inside a drill can straddle its parent. Preserve only
    // the intersection, even when neither clock step divides the other.
    if (time && isClockClip(time.clip)) {
        const parent = time.clip
        if (!isClockUnit(window.unit)) return { ...time, unit }
        const start = key > parent.key ? key : parent.key
        const end = step(key, window.unit)
        const parentEnd = step(parent.key, parent.unit)
        const until = end < parentEnd ? end : parentEnd
        const span = clockUnits.find(size => step(start, size) === until && bucket(start, size) === start)
        if (!span) return
        return { ...time, unit, clip: { key: start, unit: span } }
    }
    if (isClockUnit(window.unit)) {
        const day = key.slice(0, 10)
        const range = time?.range ?? { type: "fixed", from: day, to: day } as const
        const anchor = window.anchor ?? time?.anchor
        if (range.type !== "fixed" && anchor === undefined) return
        return { range, unit, ...(anchor !== undefined && { anchor }), clip: { key, unit: window.unit } }
    }
    const last = shiftDay(step(key, window.unit), -1)
    const from = window.from && window.from > key ? window.from : key
    const to = window.to && window.to < last ? window.to : last
    if (from > to) return
    if (time?.range && usesClock(time.range)) {
        const { anchor } = pinTime(time, window)
        if (anchor !== undefined) return { range: time.range, unit, anchor, clip: { from, to } }
        return
    }
    return { range: { type: "fixed", from, to }, unit }
}

export function periodLabel(key: string, unit: Unit) {
    if (unit === "year") return key.slice(0, 4)
    if (unit === "quarter") return key.slice(0, 4) + " Q" + Math.ceil(Number(key.slice(5, 7)) / 3)
    if (unit === "month") return key.slice(0, 7)
    if (grainSeconds(unit) >= 60) return key.slice(0, 16)
    return key
}

export function calendarSlots(keys: string[], window: CalendarWindow, partial: boolean) {
    if (!keys.length || keys.some((key) => !key)) return
    const { unit, from, to } = window
    const sorted = [...new Set(keys)].sort()
    const first = !partial && from ? window.firstKey ?? bucket(from, unit) : sorted[0]!
    const last = !partial && to ? window.lastKey ?? (isClockUnit(unit)
        ? bucket(to + " 23:59:59", unit) : bucket(to, unit)) : sorted.at(-1)!
    if (!first || !last || first > sorted[0]! || last < sorted.at(-1)!) return
    if (window.keys) {
        // Don't fabricate points during a DST jump, but retain explicit wall times.
        const visible = window.keys.filter(key => first <= key && key <= last)
        const slots = [...new Set([...visible, ...sorted])].sort()
        return slots.length <= MAX_TIME_BUCKETS ? slots : undefined
    }
    const slots: string[] = []
    for (let key = first; key <= last; key = step(key, unit)) {
        if (slots.length >= MAX_TIME_BUCKETS || key.startsWith("9999-12-31") && key !== last) return
        slots.push(key)
        if (key === last) break
    }
    return slots
}

// Intersect a bucket with the requested range before describing partial weeks and months.
export function coveredPeriod(key: string, window: CalendarWindow) {
    const { unit, from, to } = window
    if (window.interval && from && to && bucket(window.firstKey ?? from, unit) === bucket(window.lastKey ?? to, unit)) {
        return formatTimeInterval(window.interval)
    }
    if (isClockUnit(unit) || unit === "day") return periodLabel(key, unit)
    const first = from && from > key ? from : key
    const end = key.startsWith("9999-") && step(key, unit).startsWith("+") ? "9999-12-31" : shiftDay(step(key, unit), -1)
    const last = to && to < end ? to : end
    if (first === last) return first
    if (unit !== "week" && first === key && last === end) return periodLabel(key, unit)
    return first + " 至 " + last
}
