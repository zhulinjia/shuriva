import { decimal } from "../../../../shared/decimal.js"
import { defaultAnomalyMultiplier } from "../../../../shared/schemas/workspace-blocks/chart.js"
import { defaultWarningOperator, warningDirections } from "../../../../shared/schemas/workspace-blocks/warning.js"
import { colorAt, type Chart, type Plot, type Slot } from "./series.js"

export type AnalysisLine = { value: number; name: string; kind: "target" | "warning" | "average" }
export type AnalysisPlot = Plot & { summary?: string; lines?: AnalysisLine[]; note?: string }
type Decimal = NonNullable<ReturnType<typeof decimal>>
type DisplayDerived = (raw: string) => string
type Reading = { units: bigint; index: number }

// Keep every source decimal at the same scale until the final division or rendering step.
export function exact(value: Slot) {
    const raw = value.raw ?? value.values[0]
    if (value.values[0] === null) return null
    if (!Number.isFinite(value.values[0])) return undefined
    return decimal(typeof raw === "string" ? raw.trim().replace(/^([+-]?)\./, "$10.").replace(/\.(?=e|$)/i, "") : raw)
}

export function amount(units: bigint, scale: number, divisor = 1n, extra = 20) {
    const magnitude = units < 0n ? -units : units
    const places = divisor === 1n ? 0 : extra
    const rounded = (magnitude * 10n ** BigInt(places) + divisor / 2n) / divisor
    const decimals = scale + places
    const digits = rounded.toString().padStart(decimals + 1, "0")
    const split = digits.length - decimals
    const fraction = digits.slice(split).replace(/0+$/, "")
    return (units < 0n && rounded ? "-" : "") + digits.slice(0, split) + (fraction ? "." + fraction : "")
}

function mean(total: bigint, scale: number, count: number, display: DisplayDerived) {
    const raw = amount(total, scale, BigInt(count))
    return { value: Number(raw), original: display(raw) }
}

// Interpolate Q1 and Q3 at (n − 1) × p. Quartiles are in fourths. Clear the
// multiplier denominator before comparing, even for readings larger than 2^53.
function outliers(sorted: Reading[], multiplier: number) {
    const quartile = (multiple: number) => {
        const position = (sorted.length - 1) * multiple
        const low = Math.floor(position / 4)
        const weight = BigInt(position % 4)
        return sorted[low]!.units * (4n - weight) + sorted[low + 1]!.units * weight
    }
    const first = quartile(1)
    const third = quartile(3)
    const factor = decimal(multiplier)!
    const denominator = 10n ** BigInt(Math.max(0, factor.scale))
    const spread = factor.units * 10n ** BigInt(Math.max(0, -factor.scale)) * (third - first)
    const lower = first * denominator - spread
    const upper = third * denominator + spread
    return sorted.filter(({ units }) => {
        const point = units * 4n * denominator
        return point < lower || point > upper
    })
}

function annotate(slot: Slot, message: string) {
    slot.notes = [...slot.notes ?? [], message]
}

type Point = { value: number; original: string }

function rollingMean(values: (bigint | null)[], period: number, scale: number, display: DisplayDerived) {
    let sum = 0n
    let consecutive = 0
    return values.map((units, index) => {
        if (units == null) {
            sum = 0n
            consecutive = 0
            return null
        }
        sum += units
        if (++consecutive > period) sum -= values[index - period]!
        return consecutive < period ? null : mean(sum, scale, period, display)
    })
}

type AnalysisSettings = NonNullable<Chart["analysis"]>
type Annotations = { lines: AnalysisLine[]; details: string[]; notes: string[] }

function summarize({ slots }: Plot, known: Reading[], scale: number, settings: AnalysisSettings,
    { lines, details, notes }: Annotations, display: DisplayDerived) {
    const { summary, top, anomaly } = settings
    const total = known.reduce((sum, item) => sum + item.units, 0n)
    const ordered = known.toSorted((a, b) => a.units === b.units ? 0 : a.units > b.units ? -1 : 1)
    const gaps = known.length !== slots.length
    if (summary) {
        const high = slots[ordered[0]!.index]!
        const low = slots[ordered.at(-1)!.index]!
        const average = mean(total, scale, known.length, display)
        details.unshift(`最高 ${high.originals[0]}（${high.label}）`, `最低 ${low.originals[0]}（${low.label}）`, "平均 " + average.original)
        lines.push({ value: average.value, kind: "average", name: "平均线" })
    }
    if (anomaly) {
        if (known.length < 4) notes.push("识别异常值至少需要 4 个有效数据点。")
        else {
            const multiplier = settings.anomalyMultiplier ?? defaultAnomalyMultiplier
            const unusual = outliers(ordered.toReversed(), multiplier)
            for (const { index } of unusual) annotate(slots[index]!, "异常值")
            details.push(`异常值 ${unusual.length} 项（${multiplier} 倍四分位距）`)
        }
    }
    if (gaps && (summary || top || anomaly)) notes.push("统计与排名仅包含有值的数据点。")
    return { total, ordered, gaps }
}

type SeriesInput = {
    chart: Chart
    settings: AnalysisSettings
    values: (bigint | null)[]
    total: bigint
    scale: number
    gaps: boolean
    minimum: bigint
}

function addDerivedSeries({ slots, metrics }: Plot, notes: string[], input: SeriesInput, display: DisplayDerived) {
    const { chart, settings, values, total, scale, gaps, minimum } = input
    const { cumulative, movingAverage, share } = settings

    function append(name: string, points: (Point | null)[], percentage = false) {
        if (points.some((p) => p && !Number.isFinite(p.value))) {
            notes.push(name + "超出可绘制范围，已省略该曲线。")
            return
        }
        const index = metrics.length
        metrics.push({
            field: chart.yField, index, name, color: colorAt(index), mark: "line",
            axis: percentage ? "right" : "left",
        })
        slots.forEach((slot, i) => {
            const point = points[i]
            slot.values.push(point?.value ?? null)
            slot.originals.push(point?.original ?? "—")
            // An analytical value is never a new addressable source record.
            slot.indices.push(undefined)
        })
    }
    if (cumulative) {
        let sum = 0n
        let complete = true
        append("累计", values.map((units) => {
            if (units == null) complete = false
            if (!complete || units == null) return null
            sum += units
            const text = amount(sum, scale)
            return { value: Number(text), original: display(text) }
        }))
        if (gaps) notes.push("首个缺失时段起，累计值留空。")
    }
    if (movingAverage) {
        const points = rollingMean(values, movingAverage, scale, display)
        if (points.some(Boolean)) append(`${movingAverage} 期移动平均`, points)
        if (gaps || !points.some(Boolean)) notes.push(`移动平均需要连续 ${movingAverage} 期有效数据。`)
    }
    if (share) {
        if (gaps) notes.push("存在空值，无法计算占比。")
        else if (total <= 0n || minimum < 0n) notes.push("占比需要非负数值且合计大于零。")
        else {
            const digits = total.toString().length
            const points = values.map((units) => {
                const text = amount(units!, 0, total, digits - units!.toString().length + 20)
                return { value: Number(text), original: text }
            })
            if (chart.chartType === "horizontalBar") {
                slots.forEach((slot, i) => annotate(slot, "占比 " + points[i]!.original))
            } else append("占比", points, true)
        }
    }
}

export function analyze(plot: Plot, chart: Chart, partial: boolean, display: DisplayDerived = String): AnalysisPlot {
    const settings = chart.analysis
    const main = plot.metrics[0]
    if (!settings || !main || plot.metrics.length !== 1 || !plot.slots.length || plot.message) return plot
    const { target, warning, top, movingAverage, cumulative, share, summary, anomaly } = settings
    if (!(summary || top || movingAverage || cumulative || share || anomaly || target != null || warning != null)) return plot
    const lines: AnalysisLine[] = []
    if (target != null) lines.push({ value: target, kind: "target", name: "目标线" })
    if (warning != null) lines.push({ value: warning, kind: "warning", name: "预警线" })
    const readings = plot.slots.map(exact)
    if (readings.includes(undefined)) return { ...plot, lines, note: "存在无法精确读取的数值，已暂停分析。" }
    const threshold = decimal(warning)
    const scale = Math.max(0, threshold?.scale ?? 0, ...readings.map((item) => item?.scale ?? 0))
    const align = (entry: Decimal) => entry.units * 10n ** BigInt(scale - entry.scale)
    const values = readings.map((item) => item ? align(item) : null)
    const known = values.flatMap((units, index) => units == null ? [] : [{ units, index }])
    if (!known.length) return { ...plot, lines }
    const slots = plot.slots.map((slot) => ({
        ...slot, values: [...slot.values], originals: [...slot.originals], indices: [...slot.indices],
    }))
    const metrics = [...plot.metrics]
    const output: AnalysisPlot = { ...plot, slots, metrics, lines }
    const notes: string[] = []
    const details: string[] = []
    if (threshold) {
        const limit = align(threshold)
        const direction = warningDirections[settings.warningOperator ?? defaultWarningOperator]
        const alerts = known.filter(({ units }) => direction.order === 1 ? units > limit : units < limit)
        const note = direction.label + "预警线"
        for (const { index } of alerts) annotate(slots[index]!, note)
        if (alerts.length) details.push(`${alerts.length} 项${note}`)
    }
    if (partial || plot.warning) {
        if (summary || anomaly || cumulative || movingAverage || top || share) output.note = "数据范围不完整，已暂停整组分析。"
        if (details.length) output.summary = "当前结果中有 " + details.join(" · ")
        return output
    }

    const { total, ordered, gaps } = summarize(output, known, scale, settings, { lines, details, notes }, display)
    addDerivedSeries(output, notes, { chart, settings, values, total, scale, gaps, minimum: ordered.at(-1)!.units }, display)
    if (top) {
        output.slots = ordered.slice(0, top).map(({ index }) => slots[index]!)
        notes.push(`按指标从高到低显示前 ${top} 项，统计基于排名前的全部结果。`)
    }
    if (details.length) output.summary = details.join(" · ")
    if (notes.length) output.note = notes.join(" ")
    return output
}
