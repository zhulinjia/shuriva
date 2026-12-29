import { coveredPeriod, type CalendarWindow } from "./calendar.js"
import { growth } from "./comparison.js"
import type { Chart, Plot } from "./series.js"
import { exact } from "./analysis.js"

const formula = "变化率按（本期值 − 基期值）÷ 基期绝对值计算。"

export function explainTrend(chart: Chart, plot: Plot, window: CalendarWindow | undefined, partial: boolean) {
    const analysis = chart.analysis
    if (!analysis || !window || partial || plot.message || plot.warning || analysis.top ||
        chart.series?.length || chart.splitBy) return
    const last = plot.slots.at(-1)
    if (!last?.key || plot.slots.some(slot => exact(slot) === undefined)) return
    const scripted = chart.transforms?.some(binding => binding.target === chart.xField)
    const end = scripted ? last.label : coveredPeriod(last.key, window)
    if (analysis.comparison) {
        const reference = last.baseline
        if (!reference) return
        const coverage = plot.slots.filter(s => Number.isFinite(Number(s.baseline?.change))).length
        const target = reference.label + (reference.period ? " " + reference.period : "")
        return {
            headline: end + " 较" + target + " · " + reference.change,
            basis: "当前图中最后一期 " + last.originals[0] + "，" + target + " " + reference.value + "。共 " +
                plot.slots.length + " 个时段，其中 " + coverage + " 个可计算变化率。缺失和补零不作实测值。" + formula,
        }
    }
    const first = plot.slots[0]
    if (!analysis.summary || !first?.key || plot.slots.length < 2) return
    const start = scripted ? first.label : coveredPeriod(first.key, window)
    const missing = plot.slots.filter(slot => slot.indices[0] === undefined || !exact(slot)).length
    if (missing) return {
        headline: "有 " + missing + " 个时段缺少实测值，未计算首尾变化。",
        basis: start + " 至 " + end + "，缺失、空值和按设置补零的时段均不作为实测值。",
    }
    return {
        headline: start + " 至 " + end + " · 首尾变化 " + growth(last, first),
        basis: "当前图中首期 " + first.originals[0] + "，末期 " + last.originals[0] +
            "。仅比较两端的主指标，中间各期可能波动。" + formula,
    }
}
