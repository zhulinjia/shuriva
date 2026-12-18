import { bucket, calendarSlots, coveredPeriod, shiftDay, step, type CalendarWindow } from "./calendar.js"
import { colorAt, type Chart, type Plot, type Slot } from "./series.js"
import { exact, type AnalysisPlot } from "./analysis.js"

type Mode = "previous" | "year"
const label = { previous: "上期", year: "上年同期" }

function months(day: string, delta: number) {
    const first = step(day.slice(0, 8) + "01", "month", delta)
    const last = shiftDay(step(first, "month"), -1)
    return first.slice(0, 8) + (day.slice(8) > last.slice(8) ? last : day).slice(8)
}

// ISO week 1 contains January 4. A missing week 53 has no comparable period.
function priorWeek(day: string) {
    const thursday = shiftDay(bucket(day, "week"), 3)
    const year = Number(thursday.slice(0, 4))
    const first = (n: number) => bucket(String(n).padStart(4, "0") + "-01-04", "week")
    const offset = (Date.parse(day) - Date.parse(first(year))) / 86_400_000
    const prior = shiftDay(first(year - 1), offset)
    return prior < first(year) ? prior : ""
}

// Preserve the weekday inside weekly intervals and clamp month ends, including leap years.
export function comparisonWindow(window?: CalendarWindow, mode?: Mode) {
    if (!window || !mode || window.unit === "hour" || !window.from || !window.to) return
    const { unit, from, to } = window
    if (from < "0100-01-01" || to > "9998-12-31") return
    const keys = calendarSlots([bucket(from, unit), bucket(to, unit)], window, false)
    if (!keys?.length) return
    const count = keys.length
    const shift = (day: string) => {
        if (mode === "year" && unit === "week") return priorWeek(day)
        if (mode === "year" && unit === "day") return months(day, -12)
        if (unit === "day" || unit === "week") return step(day, unit, -count)
        const distance = mode === "year" ? 12 : count * (unit === "month" ? 1 : unit === "quarter" ? 3 : 12)
        const dest = months(day, -distance)
        if (day === to && from !== to && shiftDay(day, 1).endsWith("-01")) return shiftDay(step(dest.slice(0, 8) + "01", "month"), -1)
        return dest
    }
    const other = { from: shift(from), to: shift(to), unit }
    if (!other.from || !other.to || (mode === "year" && unit === "week" && keys.some((key) => !priorWeek(key)))) return
    if (other.from > other.to || (mode === "year" && unit === "day" && from.endsWith("02-29") && from === to)) return
    return { other, mode, shift }
}

type Comparison = NonNullable<ReturnType<typeof comparisonWindow>>
export type ComparisonResult = { plan?: Comparison; plot?: Plot; message?: string }

export function growth(current: Slot, previous: Slot) {
    const a = exact(current)
    const b = exact(previous)
    if (!a || !b) return "数据不完整"
    if (!b.units) return "基期为 0，无法计算增幅"
    const scale = Math.max(a.scale, b.scale)
    const old = b.units * 10n ** BigInt(scale - b.scale)
    const difference = a.units * 10n ** BigInt(scale - a.scale) - old
    const denominator = old < 0n ? -old : old
    const hundredths = ((difference < 0n ? -difference : difference) * 10000n + denominator / 2n) / denominator
    const prefix = !hundredths ? "" : difference > 0n ? "+" : "-"
    return prefix + hundredths / 100n + "." + String(hundredths % 100n).padStart(2, "0") + "%"
}

export function comparePeriod(base: AnalysisPlot, chart: Chart, result: ComparisonResult | undefined, partial: boolean): AnalysisPlot {
    if (!chart.analysis?.comparison || chart.transforms?.length) return base
    const { plan, plot, message } = result ?? {}
    const note = (text: string) => ({ ...base, note: [base.note, text].filter(Boolean).join(" ") })
    if (partial || plot?.warning || base.warning || plot?.message || base.message) return note("时间序列不完整，已暂停对比。")
    if (base.slots.some(s => exact(s) === undefined) || plot?.slots.some(s => exact(s) === undefined)) {
        return note("存在无法精确读取的数值，已暂停对比。")
    }
    if (!plan || !plot) return note(message || "对比已暂停，请选择明确日期范围和日或更大粒度。")
    const name = label[plan.mode]
    const index = base.metrics.length
    const metric = { field: chart.yField, index, name, color: colorAt(index), mark: "line" as const, format: chart.valueFormat }
    const byKey = new Map(plot.slots.map((slot) => [slot.key, slot]))
    const slots = base.slots.map((slot) => {
        const leap = plan.mode === "year" && plan.other.unit === "day" && slot.key?.endsWith("-02-29")
        const key = slot.key && !leap ? bucket(plan.shift(slot.key), plan.other.unit) : undefined
        const prior = key ? byKey.get(key) : undefined
        const measured = slot.indices[0] !== undefined && prior?.indices[0] !== undefined
        const change = leap ? "闰日没有对应日期" : measured && prior ? growth(slot, prior) : "数据不完整"
        const baseline = { period: key ? coveredPeriod(key, plan.other) : "", label: name,
            value: prior?.originals[0] ?? "无记录", change }
        const notes = [...(slot.notes ?? []), "较" + name + " " + change]
        return { ...slot, notes, baseline, indices: [...slot.indices, undefined], values: [...slot.values, prior?.values[0] ?? null],
            originals: [...slot.originals, prior ? prior.originals[0]! + "（" + baseline.period + "）" : "无记录"] }
    })
    return { ...base, slots, metrics: [...base.metrics, metric] }
}
