import { valueFormatSchema } from "./value-format.js"
import { fieldLabel, statisticLabels } from "./statistic-labels.js"
import { chartTimeUnits, chartQueryParamsSchema } from "../workspace-query.js"
import { z } from "zod"
import { componentTitle, identifier } from "./common.js"

export const chartTimeSchema = z.strictObject({
    range: z.enum(["all", "today", "yesterday", "last7", "last30", "last90", "thisWeek", "thisMonth", "thisQuarter", "thisYear", "custom"]),
    from: chartQueryParamsSchema.shape.from,
    to: chartQueryParamsSchema.shape.to,
    unit: z.enum(chartTimeUnits).optional(),
    fill: z.enum(["gap", "zero"]).optional(),
})
export type ChartTime = z.infer<typeof chartTimeSchema>

export const chartSeriesSchema = z.strictObject({
    field: identifier,
    label: fieldLabel.optional(),
    format: valueFormatSchema.optional(),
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
    unit: z.string().trim().min(1).max(16).optional(),
    xTitle: z.string().trim().min(1).max(40).optional(),
    yTitle: z.string().trim().min(1).max(40).optional(),
})
export type ChartAppearance = z.infer<typeof chartAppearanceSchema>

export const chartAnalysisSchema = z.strictObject({
    comparison: z.enum(["previous", "year"]).optional(),
    cumulative: z.boolean().optional(),
    movingAverage: z.number().int().min(2).max(90).optional(),
    summary: z.boolean().optional(),
    top: z.number().int().min(1).max(100).optional(),
    share: z.boolean().optional(),
    target: z.number().finite().optional(),
    warning: z.number().finite().optional(),
    anomaly: z.boolean().optional(),
})
export type ChartAnalysis = z.infer<typeof chartAnalysisSchema>

export const chartSchema = z.strictObject({
    analysis: chartAnalysisSchema.optional(),
    links: z.array(identifier).min(1).max(6).optional(),
    appearance: chartAppearanceSchema.optional(),
    series: z.array(chartSeriesSchema).min(1).max(7).optional(),
    splitBy: identifier.optional(),
    time: chartTimeSchema.optional(),
    xFormat: valueFormatSchema.optional(),
    valueFormat: valueFormatSchema.optional(),
    fieldLabels: statisticLabels.optional(),
    id: identifier, type: z.literal("chart"), title: componentTitle, queryId: identifier,
    chartType: z.enum(Object.keys(chartTypeNames) as ChartType[]), xField: identifier, yField: identifier,
}).describe("展示查询返回的有序数据点，xField 为横轴，yField 为数值列。")

function comparable(format?: ChartSeries["format"]) {
    return [format?.format === "currency" ? format.currency ?? "CNY" : format?.format === "percent" ? "percent" : "number", format?.scale ?? "unit"].join("/")
}

export function chartTypeIssue(chart: z.infer<typeof chartSchema>) {
    const { chartType: type, series = [], splitBy } = chart
    if (chart.analysis) {
        const { comparison, top, movingAverage, cumulative } = chart.analysis
        if (!["line", "bar", "area", "horizontalBar"].includes(type) || series.length || splitBy) return "分析需要单指标折线、柱状、面积或条形图。"
        if ((comparison || movingAverage || cumulative) && (top || type === "horizontalBar")) return "时间对比、累计及移动平均不能与排名或条形图同时使用。"
        if (comparison && (!chart.time || chart.time.range === "all" || chart.time.unit === "hour")) return "同期对比需要明确日期范围和日或更大的粒度。"
    }
    if (["pie", "donut", "funnel", "scatter"].includes(type) && (series.length || splitBy)) return "该图形仅支持单指标。"
    if (type === "heatmap" && !splitBy) return "热力图需要第二个分组维度。"
    if (type === "combo" && (!series.length || series.every((m) => m.mark === "bar"))) return "组合图需要增加折线或面积指标。"
    if (!["line", "bar", "area", "combo"].includes(type) && series.some((m) => m.mark)) return "当前图形不支持混合标记。"
    if (type === "stackedArea" || type === "stackedBar") {
        if (!splitBy && !series.length) return "堆叠图需要多指标或拆分维度。"
        if (series.some((m) => m.axis === "right")) return "堆叠图仅支持同一纵轴。"
    }
    const right = series.find((m) => m.axis === "right")
    if (series.some((m) => comparable(m.format) !== comparable(m.axis === "right" ? right?.format : chart.valueFormat))) {
        return "同一数值轴需要相同单位，请将不同单位的指标放到右轴。"
    }
}
