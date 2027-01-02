import { isClockUnit } from "../../../../shared/time-grain.js"
import { comparisonWindow } from "../../../../shared/calendar-comparison.js"
import type { CalendarBounds } from "../../../../shared/schemas/time-range.js"
import type { ChartQueryParams, WorkspaceQuery } from "../../../../shared/schemas/workspace-query.js"
import { bucket, displayedRequest, coveredPeriod, preciseWindow, type CalendarWindow, type ChartViewTime } from "./calendar.js"
import type { BlockResult } from "../shared/types.js"
import { colorAt, projectSeries, type Chart, type Plot, type Slot } from "./series.js"
import { amount, exact, type AnalysisPlot } from "./analysis.js"

type Mode = "previous" | "year"
const label = { previous: "上期", year: "上年同期" }

export { comparisonWindow }
type Comparison = NonNullable<ReturnType<typeof comparisonWindow>>
export type ComparisonResult = { plan?: Comparison; matches?: CalendarBounds["matches"]; plot?: Plot; message?: string }

type ComparisonRead = { params: ChartQueryParams; window: CalendarWindow; plan?: Comparison }

export function comparisonRead(time: ChartViewTime, window?: CalendarWindow, mode?: Mode): ComparisonRead | undefined {
    if (!mode || !window) return
    if (preciseWindow(time)) {
        if (window.anchor === undefined || !window.interval) return
        return { params: { ...displayedRequest(time, window), compare: mode }, window }
    }
    // Resizing an automatic chart may change the bins, never the number
    // of days in its baseline. Align the primary pieces on the server.
    if (time.range && !time.unit) {
        if (window.anchor === undefined) return
        return { params: { range: time.range, unit: window.unit, anchor: window.anchor, compare: mode }, window }
    }
    const plan = comparisonWindow(window, mode)
    if (!plan) return
    const { from, to, unit } = plan.other
    return { params: { unit, range: { type: "fixed", from, to } }, window: plan.other, plan }
}

// A reader owns the request lifecycle. Alignment, projection and incomplete-result handling are shared.
export function chartComparison(component: Chart, query: WorkspaceQuery, time: ChartViewTime, primary: BlockResult,
    read: ComparisonRead | undefined, prior: BlockResult, paused?: string) {
    if (!component.analysis?.comparison) return { result: primary }
    const unavailable = !!read && (prior.status === "error" || prior.status === "paused")
    const message = primary.history ? "历史预览不执行同期对比。"
        : !read ? paused
        : unavailable ? (query.api && prior.failure && !prior.failure.retryable ? prior.failure.message : "对比时段暂时无法查询。")
        : primary.pending || prior.pending || primary.status !== "ready" || prior.status !== "ready" ? "正在查询对比时段…"
        : prior.hasMore || query.offset > 0 ? "对比时段数据不完整，已暂停对比。"
        : query.api && !prior.rows.length ? "当前接口快照没有可用的对比记录，请检查接口查询范围。" : undefined
    const otherWindow = read && prior.calendar?.keys ? { ...read.window, keys: prior.calendar.keys } : read?.window
    const comparison = {
        unavailable, retry: read && prior.failure?.retryable ? prior.refresh : undefined,
        plan: read?.plan, matches: read?.params.compare ? prior.calendar?.matches : undefined, message,
        plot: read && !message ? projectSeries(component, prior.rows, prior.transforms, time, otherWindow) : undefined,
    }
    const result = !read ? primary : {
        ...primary,
        inspection: primary.inspection && {
            ...primary.inspection, secondary: { label: "对比时段", read: prior.inspection?.read },
        },
        pending: primary.pending || prior.pending, refreshing: primary.refreshing || prior.refreshing,
    }
    return { result, comparison }
}

export function growth(current: Slot, previous: Slot) {
    const a = exact(current)
    const b = exact(previous)
    if (!a || !b) return "数据不完整"
    if (!b.units) return "基期为 0，无法计算增幅"
    const scale = Math.max(a.scale, b.scale)
    const old = b.units * 10n ** BigInt(scale - b.scale)
    const difference = a.units * 10n ** BigInt(scale - a.scale) - old
    const denominator = old < 0n ? -old : old
    return amount(difference, 0, denominator, denominator.toString().length + 20)
}

export function comparePeriod(base: AnalysisPlot, chart: Chart, result: ComparisonResult | undefined, partial: boolean): AnalysisPlot {
    if (!chart.analysis?.comparison) return base
    const { plan, matches, plot, message } = result ?? {}
    const note = (text: string) => ({ ...base, note: [base.note, text].filter(Boolean).join(" ") })
    if (partial || plot?.warning || base.warning || plot?.message || base.message) return note("时间序列不完整，已暂停对比。")
    if (base.slots.some(s => exact(s) === undefined) || plot?.slots.some(s => exact(s) === undefined)) {
        return note("存在无法精确读取的数值，已暂停对比。")
    }
    if ((!plan && !matches) || !plot) return note(message || "对比已暂停，请选择明确的时间范围。")
    const name = label[chart.analysis.comparison]
    const periods = matches && new Map(matches.map(match => [match.key, match.period]))
    const index = base.metrics.length
    const metric = { field: chart.yField, index, name, color: colorAt(index), mark: "line" as const }
    const byKey = new Map(plot.slots.map((slot) => [slot.key, slot]))
    const slots = base.slots.map((slot) => {
        const leap = plan?.mode === "year" && (plan.other.unit === "day" || isClockUnit(plan.other.unit)) &&
            slot.key?.slice(5, 10) === "02-29"
        // Precise baselines are returned under current keys. A missing match cannot inherit an unrelated point.
        const key = !slot.key || leap ? undefined : plan ? bucket(plan.shift(slot.key), plan.other.unit)
            : periods?.has(slot.key) ? slot.key : undefined
        const calendarSpan = key ? plan ? coveredPeriod(key, plan.other) : periods?.get(key) ?? "" : ""
        const prior = key ? byKey.get(key) : undefined
        const period = chart.transforms?.some(binding => binding.target === chart.xField) ? prior?.label ?? "" : calendarSpan
        const measured = slot.indices[0] !== undefined && prior?.indices[0] !== undefined
        const change = leap ? "闰日没有对应日期" : !key ? "无对应时段" : measured && prior ? growth(slot, prior) : "数据不完整"
        const baseline = { period, label: name,
            value: prior?.originals[0] ?? "无记录", change }
        const notes = [...(slot.notes ?? []), "较" + name + " " + change]
        if (prior && period) notes.push(name + "时段 · " + period)
        if (prior?.indices[0] === undefined && prior?.values[0] === 0) notes.push(name + " · 按设置补零")
        return { ...slot, notes, baseline, indices: [...slot.indices, undefined], values: [...slot.values, prior?.values[0] ?? null],
            originals: [...slot.originals, baseline.value] }
    })
    return { ...base, slots, metrics: [...base.metrics, metric] }
}
