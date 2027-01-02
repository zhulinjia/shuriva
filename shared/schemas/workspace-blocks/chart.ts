import { fieldLabel, statisticLabels } from "./statistic-labels.js"
import { comparisonModeSchema, periodSchema, timeRangeSchema } from "../time-range.js"
import { chartTimeUnits } from "../workspace-query.js"
import { z } from "zod"
import { componentTitle, identifier } from "./common.js"
import { publicRule } from "../protocol-fields.js"
import { defaultWarningOperator, warningOperatorSchema } from "./warning.js"

export const chartTimeSchema = z.strictObject({
    range: timeRangeSchema.optional(),
    unit: z.enum(chartTimeUnits).optional().describe("用户指定分组时填写。省略即按范围、字段精度和可用宽度自动选择。s、m、h 分别表示秒、分钟和小时。"),
    fill: z.enum(["gap", "zero"]).optional(),
})
export type ChartTime = z.infer<typeof chartTimeSchema>

export const chartSeriesSchema = z.strictObject({
    field: identifier,
    label: fieldLabel.optional(),
    axis: z.enum(["left", "right"]).optional(),
    mark: z.enum(["line", "bar", "area"]).optional(),
})
export type ChartSeries = z.infer<typeof chartSeriesSchema>

export { chartTypeNames, type ChartType } from "./chart-types.js"
import { chartTypeNames, type ChartType } from "./chart-types.js"

export const chartAppearanceSchema = z.strictObject({
    legend: z.boolean().optional(), grid: z.boolean().optional(),
    labels: z.boolean().optional(), smooth: z.boolean().optional(),
    height: z.number().int().min(180).max(600).optional(),
    palette: z.enum(["default", "ocean", "warm"]).optional(),
    xTitle: z.string().trim().min(1).max(40).optional(),
    yTitle: z.string().trim().min(1).max(40).optional(),
})
export type ChartAppearance = z.infer<typeof chartAppearanceSchema>

export const defaultAnomalyMultiplier = 1.5
export const chartAnalysisSchema = z.strictObject({
    comparison: comparisonModeSchema.optional().describe("指定时间范围后支持上期或上年同期，支持秒至年。滚动秒、分钟和小时的上期与当前等长。"),
    cumulative: z.boolean().optional(),
    movingAverage: z.number().int().min(2).max(90).optional(),
    summary: z.boolean().optional(),
    top: z.number().int().min(1).max(100).optional(),
    share: z.boolean().optional(),
    target: z.number().finite().optional(),
    warning: z.number().finite().optional(),
    warningOperator: warningOperatorSchema.optional().describe(`按原始数值严格比较，lt 低于、gt 高于，默认 ${defaultWarningOperator}。须指定 warning。`),
    anomaly: z.boolean().optional(),
    anomalyMultiplier: z.number().positive().optional().describe(`启用 anomaly 时，低于 Q1 或高于 Q3 超过该倍数的四分位距标为异常，默认 ${defaultAnomalyMultiplier}。`),
}).refine(item => item.warningOperator === undefined || item.warning !== undefined, publicRule("预警方向需要指定预警值。"))
    .refine(item => item.anomalyMultiplier === undefined || item.anomaly, publicRule("四分位距倍数需要启用异常值标记。"))
export type ChartAnalysis = z.infer<typeof chartAnalysisSchema>

export const chartSchema = z.strictObject({
    analysis: chartAnalysisSchema.optional(),
    appearance: chartAppearanceSchema.optional(),
    series: z.array(chartSeriesSchema).min(1).max(7).optional(),
    splitBy: identifier.optional(),
    period: periodSchema.optional(),
    time: chartTimeSchema.optional(),
    fieldLabels: statisticLabels.optional(),
    id: identifier, type: z.literal("chart"), title: componentTitle, queryId: identifier,
    chartType: z.enum(Object.keys(chartTypeNames) as ChartType[]), xField: identifier, yField: identifier,
}).describe("展示查询返回的有序数据点，xField 为横轴，yField 为数值列。")

type Chart = z.infer<typeof chartSchema>

export function usesSeriesPlot(type: ChartType) {
    return !["pie", "donut", "scatter", "funnel", "heatmap"].includes(type)
}

export function chartAppearanceOptions({ chartType: type, series = [], splitBy, analysis }: Chart) {
    const plot = usesSeriesPlot(type)
    // Comparisons, cumulative sums and moving averages add curves. Horizontal
    // shares are annotations only, while vertical shares add another curve.
    const derived = !!(analysis?.comparison || analysis?.cumulative || analysis?.movingAverage ||
        (analysis?.share && type !== "horizontalBar"))
    const smooth = plot && (["area", "line", "stackedArea", "combo"].includes(type) || derived ||
        series.some(({ mark }) => mark === "line" || mark === "area"))
    return {
        legend: !!splitBy || series.length > 0 || derived, grid: plot, labels: plot, smooth, height: plot,
        // Every chart has a caption (including categories and values on a pie).
        palette: true, xTitle: true, yTitle: true,
    }
}

export function chartTypeIssue(chart: Chart) {
    const { chartType: type, series = [], splitBy } = chart
    if (chart.analysis) {
        const { comparison, top, movingAverage, cumulative } = chart.analysis
        if (!["line", "bar", "area", "horizontalBar"].includes(type) || series.length || splitBy) return "分析需要单指标折线、柱状、面积或条形图。"
        if ((comparison || movingAverage || cumulative) && (top || type === "horizontalBar")) return "时间对比、累计及移动平均不能与排名或条形图同时使用。"
        if (comparison && !chart.time?.range) return "同期对比需要明确的时间范围。"
    }
    if (["pie", "donut", "funnel", "scatter"].includes(type) && (series.length || splitBy)) return "该图形仅支持单指标。"
    if (type === "heatmap" && !splitBy) return "热力图需要第二个分组维度。"
    if (type === "combo" && (!series.length || series.every((m) => m.mark === "bar"))) return "组合图需要增加折线或面积指标。"
    if (!["line", "bar", "area", "combo"].includes(type) && series.some((m) => m.mark)) return "当前图形不支持混合标记。"
    if (type === "stackedArea" || type === "stackedBar") {
        if (!splitBy && !series.length) return "堆叠图需要多指标或拆分维度。"
        if (series.some((m) => m.axis === "right")) return "堆叠图仅支持同一纵轴。"
    }
}
