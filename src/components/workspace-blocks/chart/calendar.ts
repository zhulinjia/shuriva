import type { ChartTime } from "../../../../shared/schemas/workspace-blocks/chart.js"

export type Unit = NonNullable<ChartTime["unit"]>
export const units = { hour: "小时", day: "日", week: "周", month: "月", quarter: "季度", year: "年" }
export const ranges = {
    all: "全部时间", today: "今天", yesterday: "昨天", last7: "近 7 天", last30: "近 30 天", last90: "近 90 天",
    thisWeek: "本周", thisMonth: "本月", thisQuarter: "本季度", thisYear: "本年", custom: "自定义",
}

// Calendar arithmetic on date keys, independent of daylight saving and browser offset.
const day = 86_400_000
export function localDay(now: Date) {
    return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
}
function stamp(key: string) {
    return Date.parse(key.slice(0, 10) + "T" + (key.length > 10 ? key.slice(11, 13) : "00") + ":00:00Z")
}
const isoDay = (date: number) => new Date(date).toISOString().slice(0, 10)
export function shiftDay(key: string, days: number) {
    return isoDay(stamp(key) + days * day)
}

export function bucket(key: string, unit: Unit) {
    const t = stamp(key)
    if (!Number.isFinite(t)) return ""
    const date = new Date(t)
    if (unit === "hour") return date.toISOString().slice(0, 19).replace("T", " ")
    if (unit === "week") return isoDay(t - ((date.getUTCDay() + 6) % 7) * day)
    if (unit !== "day") date.setUTCDate(1)
    if (unit === "quarter") date.setUTCMonth(Math.floor(date.getUTCMonth() / 3) * 3)
    if (unit === "year") date.setUTCMonth(0)
    return isoDay(date.getTime())
}

export function step(key: string, unit: Unit, count = 1) {
    const date = new Date(stamp(key))
    if (unit === "hour") date.setUTCHours(date.getUTCHours() + count)
    else if (unit === "day" || unit === "week") date.setUTCDate(date.getUTCDate() + count * (unit === "day" ? 1 : 7))
    else date.setUTCMonth(date.getUTCMonth() + count * (unit === "year" ? 12 : unit === "quarter" ? 3 : 1))
    return unit === "hour" ? date.toISOString().slice(0, 19).replace("T", " ") : isoDay(date.getTime())
}

export function interval(time: ChartTime, today: string) {
    const unit = time.unit ?? "day"
    const range = time.range
    if (range === "all") return { unit }
    if (range === "custom") return { unit, from: time.from, to: time.to }
    const to = range === "yesterday" ? shiftDay(today, -1) : today
    const start = { thisWeek: "week", thisMonth: "month", thisQuarter: "quarter", thisYear: "year" } as const
    const days = { last7: 7, last30: 30, last90: 90, today: 1, yesterday: 1 }
    const from = range in start ? bucket(to, start[range as keyof typeof start]) : shiftDay(to, 1 - days[range as keyof typeof days])
    return { from, to, unit }
}

export type CalendarWindow = ReturnType<typeof interval>
export const finer: Partial<Record<Unit, Unit>> = { year: "quarter", quarter: "month", month: "day", week: "day", day: "hour" }

export function drillWindow(window: CalendarWindow, key: string): ChartTime | undefined {
    const unit = finer[window.unit]
    if (!unit || !key || key.startsWith("9999-")) return
    const last = shiftDay(step(key, window.unit), -1)
    const from = window.from && window.from > key ? window.from : key
    const to = window.to && window.to < last ? window.to : last
    if (from <= to) return { range: "custom", unit, from, to }
}


export function periodLabel(key: string, unit: Unit) {
    if (unit === "year") return key.slice(0, 4)
    if (unit === "quarter") return key.slice(0, 4) + " Q" + Math.ceil(Number(key.slice(5, 7)) / 3)
    if (unit === "month") return key.slice(0, 7)
    if (unit === "hour") return key.slice(0, 16)
    return key
}

export function calendarSlots(keys: string[], window: CalendarWindow, partial: boolean) {
    if (!keys.length || keys.some((key) => !key)) return
    const { unit, from, to } = window
    const sorted = [...new Set(keys)].sort()
    const first = !partial && from ? bucket(from, unit) : sorted[0]!
    let end = !partial && to ? bucket(to, unit) : sorted.at(-1)!
    if (!partial && to && unit === "hour") end = step(end, unit, 23)
    if (!first || !end || first > sorted[0]! || end < sorted.at(-1)!) return
    const slots: string[] = []
    for (let key = first; key <= end; key = step(key, unit)) {
        if (slots.length >= 500 || key.startsWith("9999-12-31") && key !== end) return
        slots.push(key)
        if (key === end) break
    }
    return slots
}

// Intersect a bucket with the requested range before describing partial weeks and months.
export function coveredPeriod(key: string, window: CalendarWindow) {
    const { unit, from, to } = window
    if (unit === "hour" || unit === "day") return periodLabel(key, unit)
    const first = from && from > key ? from : key
    const end = key.startsWith("9999-") && step(key, unit).startsWith("+") ? "9999-12-31" : shiftDay(step(key, unit), -1)
    const last = to && to < end ? to : end
    if (first === last) return first
    if (unit !== "week" && first === key && last === end) return periodLabel(key, unit)
    return first + " 至 " + last
}
