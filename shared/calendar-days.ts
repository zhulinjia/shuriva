import { grainSeconds, isClockUnit, type ChartTimeUnit } from "./time-grain.js"
import type { Period, TimeInterval, TimeRange } from "./schemas/time-range.js"

export const timeUnits = { second: "秒", minute: "分钟", hour: "小时", day: "天", week: "周", month: "个月", quarter: "个季度", year: "年" }
type Unit = ChartTimeUnit
const isoDay = (date: Date) => date.toISOString().slice(0, 10)

// Calendar keys are wall dates. UTC arithmetic on these keys is independent of
// DST. Convert to an instant only when the start and end dates have been chosen.
export function localTimestamp(now: Date) {
    return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, -1).replace("T", " ")
}

export function localDay(now: Date) {
    return localTimestamp(now).slice(0, 10)
}

export function shiftDay(key: string, days: number) {
    return step(key.slice(0, 10), "day", days)
}

function dateKey(key: string) {
    const clock = key.length > 10 ? key.slice(11, 19).padEnd(8, ":00:00") : "00:00:00"
    return new Date(key.slice(0, 10) + "T" + clock + "Z")
}

export function bucket(key: string, unit: Unit) {
    const date = dateKey(key)
    if (!Number.isFinite(date.getTime())) return ""
    if (isClockUnit(unit)) {
        const size = grainSeconds(unit) * 1000
        return new Date(Math.floor(date.getTime() / size) * size).toISOString().slice(0, 19).replace("T", " ")
    }
    if (unit === "week") date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7)
    if (unit === "month" || unit === "quarter" || unit === "year") date.setUTCDate(1)
    if (unit === "quarter") date.setUTCMonth(Math.floor(date.getUTCMonth() / 3) * 3)
    if (unit === "year") date.setUTCMonth(0)
    return isoDay(date)
}

export function step(key: string, unit: Unit, count = 1) {
    const date = dateKey(key)
    if (isClockUnit(unit)) date.setUTCSeconds(date.getUTCSeconds() + count * grainSeconds(unit))
    else if (unit === "day" || unit === "week") date.setUTCDate(date.getUTCDate() + count * (unit === "day" ? 1 : 7))
    else {
        const day = date.getUTCDate()
        date.setUTCMonth(date.getUTCMonth() + count * (unit === "year" ? 12 : unit === "quarter" ? 3 : 1), 1)
        const last = new Date(date)
        last.setUTCMonth(last.getUTCMonth() + 1, 0)
        date.setUTCDate(Math.min(day, last.getUTCDate()))
    }
    return isClockUnit(unit) ? date.toISOString().slice(0, 19).replace("T", " ") : isoDay(date)
}

const midnight = (key: string) => new Date(key + "T00:00:00")

function calendarEdges(range: Extract<TimeRange, { type: "calendar" }>, now: Date, today: string) {
    const { unit, offset = 0, startDay = 1, endDay } = range
    const first = step(bucket(today, unit), unit, offset)
    const after = step(first, unit)
    const clamp = (key: string) => key > after ? after : key
    const start = midnight(clamp(shiftDay(first, startDay - 1)))
    if (range.toDate || range.throughToday) {
        const target = step(today, unit, offset)
        if (range.throughToday) return { start, end: midnight(shiftDay(target, 1)) }
        const end = new Date(now)
        if (offset) end.setFullYear(Number(target.slice(0, 4)), Number(target.slice(5, 7)) - 1, Number(target.slice(8)))
        return { start, end }
    }
    return { start, end: midnight(endDay ? clamp(shiftDay(first, endDay)) : after) }
}

function edges(range: TimeRange, now: Date) {
    const today = localDay(now)
    if (range.type === "fixed") return { start: midnight(range.from), end: midnight(shiftDay(range.to, 1)) }
    if (range.type === "calendar") return calendarEdges(range, now, today)
    if (range.unit === "hour" || range.unit === "minute" || range.unit === "second") {
        const duration = range.count * grainSeconds(range.unit) * 1000
        return { start: new Date(now.getTime() - duration), end: new Date(now) }
    }
    const after = shiftDay(today, 1)
    return { start: midnight(step(after, range.unit, -range.count)), end: midnight(after) }
}

export function usesClock(range: TimeRange) {
    return range.type === "calendar" ? !!range.toDate : range.type === "rolling" && (range.unit === "hour" || range.unit === "minute" || range.unit === "second")
}

/** The same half-open interval drives the query and the inclusive axis labels.
 * An absent day (e.g. February 31) produces an empty interval, never an unbounded read. */
export function resolveTimeRange(range: TimeRange, now = new Date()) {
    const { start, end } = edges(range, now)
    return calendarInterval(start.getTime(), end.getTime())
}

export function calendarInterval(start: number, end: number, timezone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
    return { start, end, timezone, from: localDay(new Date(start)), to: localDay(new Date(end - 1)) }
}

export function intersectIntervals(a: TimeInterval, b: TimeInterval) {
    const start = Math.max(a.start, b.start)
    const end = Math.min(a.end, b.end)
    if (start < end) return calendarInterval(start, end, a.timezone)
}

let intervalFormatter: { timezone: string; format: Intl.DateTimeFormat } | undefined

export function formatTimeInterval({ start, end, timezone }: TimeInterval) {
    const format = intervalFormatter?.timezone === timezone ? intervalFormatter.format : new Intl.DateTimeFormat("sv-SE", {
        timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
        hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3,
    })
    intervalFormatter = { timezone, format }
    const stamp = (ms: number) => format.format(ms).replace(",", ".").replace(/\.000$/, "").replace(/:00$/, "")
    return stamp(start) + " 至 " + stamp(end)
}

export function rangeKey(range?: TimeRange) {
    if (!range) return "all"
    if (range.type === "fixed") return JSON.stringify([range.type, range.from, range.to])
    if (range.type === "rolling") return JSON.stringify([range.type, range.unit, range.count])
    return JSON.stringify([range.type, range.unit, range.offset ?? 0, range.startDay ?? 1, range.endDay ?? 31,
        !!range.throughToday, !!range.toDate])
}

function calendarLabel(unit: Extract<TimeRange, { type: "calendar" }>["unit"], offset: number) {
    if (unit === "day" && Math.abs(offset) <= 2) return ["前天", "昨天", "今天", "明天", "后天"][offset + 2]!
    if (unit === "year" && Math.abs(offset) <= 1) return ["去年", "今年", "明年"][offset + 1]!
    if (Math.abs(offset) <= 1) {
        const name = unit === "quarter" ? "季度" : unit === "month" ? "月" : timeUnits[unit]
        return (offset === 0 ? "本" : offset === -1 ? "上" : "下") + name
    }
    return Math.abs(offset) + " " + timeUnits[unit] + (offset < 0 ? "前" : "后")
}

export function rangeLabel(range?: TimeRange) {
    if (!range) return "全部时间"
    if (range.type === "fixed") return range.from === range.to ? range.from : range.from + " 至 " + range.to
    if (range.type === "rolling") return "最近 " + range.count + " " + timeUnits[range.unit]
    const base = calendarLabel(range.unit, range.offset ?? 0)
    if (range.startDay || range.endDay) return base + (range.startDay ?? 1) + " 日至" + (range.endDay ? range.endDay + " 日" : "月末")
    if (range.toDate) return base + (range.offset ? "同期" : "至今")
    if (range.throughToday) return base + (range.offset ? "同期（含当日）" : "截至今日")
    return base
}

export function describePeriod(period?: Period) {
    return period ? period.field + " · " + rangeLabel(period.range) : "不限时段"
}

export function periodTitle(card: { title: string; period?: Period }, next?: Period | null) {
    const normalize = (title: string) => title.replace(/\s+/gu, "")
    const automatic = (range?: TimeRange) => range?.type === "fixed" ? "指定时段" : rangeLabel(range)
    if (!card.period || ![automatic(card.period.range), rangeLabel(card.period.range)].some(label => normalize(label) === normalize(card.title))) return card.title
    return automatic(next?.range)
}
