import { grainSeconds, isClockUnit } from "./time-grain.js"
import { bucket, shiftDay, step } from "./calendar-days.js"
import { MAX_TIME_BUCKETS } from "./schemas/time-range.js"
import type { ChartTimeUnit } from "./schemas/workspace-query.js"

type Unit = ChartTimeUnit
type Mode = "previous" | "year"
type Window = { unit: Unit; from?: string; to?: string }

// ISO week 1 contains January 4. A missing week 53 has no comparable period.
export function priorWeek(day: string) {
    const thursday = shiftDay(bucket(day, "week"), 3)
    const year = Number(thursday.slice(0, 4))
    const first = (n: number) => bucket(String(n).padStart(4, "0") + "-01-04", "week")
    const offset = (Date.parse(day) - Date.parse(first(year))) / 86_400_000
    const prior = shiftDay(first(year - 1), offset)
    return prior < first(year) ? prior : ""
}

// Use calendar units for whole dates. Even sub-day charts of a full day
// compare with the preceding local day, including on a DST transition.
export function comparisonWindow(window?: Window, mode?: Mode) {
    if (!window || !mode || !window.from || !window.to) return
    const { unit, from, to } = window
    if (from > to || from < "0100-01-01" || to > "9998-12-31") return
    const grain = isClockUnit(unit) ? "day" : unit
    const end = bucket(to, grain)
    let count = 0
    for (let key = bucket(from, grain); key <= end; key = step(key, grain)) {
        if (!key || ++count * (isClockUnit(unit) ? 86400 / grainSeconds(unit) : 1) > MAX_TIME_BUCKETS) return
        if (mode === "year" && grain === "week" && !priorWeek(key)) return
    }
    if (!count) return
    const shift = (key: string) => {
        const day = key.slice(0, 10)
        if (mode === "year" && grain === "week") return priorWeek(day)
        if (grain === "day" || grain === "week") {
            return (mode === "year" ? step(day, "year", -1) : step(day, grain, -count)) + key.slice(10)
        }
        const distance = mode === "year" ? 12 : count * (grain === "month" ? 1 : grain === "quarter" ? 3 : 12)
        const dest = step(day, "month", -distance)
        if (day === to && from !== to && shiftDay(day, 1).endsWith("-01")) return shiftDay(step(dest.slice(0, 8) + "01", "month"), -1)
        return dest
    }
    const other = { from: shift(from), to: shift(to), unit }
    if (!other.from || !other.to || other.from > other.to ||
        (mode === "year" && grain === "day" && from.endsWith("02-29") && from === to)) return
    return { other, mode, shift }
}
