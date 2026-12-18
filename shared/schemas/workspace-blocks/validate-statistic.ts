import type { z } from "zod"
import type { interactiveDocument } from "../workspace.js"
import type { WorkspaceQuery } from "../workspace-query.js"
import { WORKSPACE_QUERY_FILTER_LIMIT } from "../workspace-query.js"
import { chartTypeIssue } from "./chart.js"
import { statisticFields } from "./statistic-labels.js"
import { supportsValueFormat } from "./value-format.js"

type Statistic = Extract<z.infer<typeof interactiveDocument>["components"][number], { type: "chart" | "metric" }>

export function validateStatistic(component: Statistic, query: WorkspaceQuery, path: (string | number)[], context: z.RefinementCtx) {
    if (component.type === "chart") {
        const stats = component.analysis
        const aggregate = query.aggregates?.find((item) => item.as === component.yField)
        if (stats && (component.transforms?.length ||
            ((stats.cumulative || stats.movingAverage) && query.timeBucket?.as !== component.xField) ||
            ((stats.cumulative || stats.share) && (!aggregate || !["sum", "count"].includes(aggregate.fn))))) {
            context.addIssue({ code: "custom", path: [...path, "analysis"], message: "仅普通求和或计数可累计、算占比。移动平均及累计需时间轴，分析不可与显示脚本混用。" })
        }
        const issue = chartTypeIssue(component)
        if (issue) context.addIssue({ code: "custom", path: [...path, "chartType"], message: issue })
        const { series = [], splitBy, xField, yField } = component
        const keys = [xField, yField, ...series.map((s) => s.field)]
        if (new Set(keys).size !== keys.length || series.some((s) => !query.fields.includes(s.field) ||
            s.format && !supportsValueFormat(query, s.field, s.format, true))) {
            context.addIssue({ code: "custom", path: [...path, "series"], message: "图表系列需要互不重复的查询输出和对应数值格式。" })
        }
        if (splitBy && (series.length || keys.includes(splitBy) || !query.fields.includes(splitBy) ||
            !query.groupBy?.includes(splitBy) || !(query.groupBy.includes(xField) || query.timeBucket?.as === xField))) {
            context.addIssue({ code: "custom", path: [...path, "splitBy"], message: "系列拆分需要另一个已输出的分组维度，且只支持一个数值指标。" })
        }
    }
    if (component.type === "chart" && component.time) {
        const { range, from, to, unit } = component.time
        const badRange = range === "custom" ? !from || !to || from > to : from !== undefined || to !== undefined
        if (badRange || (range !== "all" && query.filters.length > WORKSPACE_QUERY_FILTER_LIMIT - 2) || query.timeBucket?.as !== component.xField || (component.transforms?.length && unit && unit !== "day")) {
            context.addIssue({ code: "custom", path: [...path, "time"], message: "时间设置需要日期分组横轴和有效区间，已绑定脚本的图表只允许按日统计。" })
        }
    }
    const field = component.type === "metric" ? component.field : component.yField
    if (component.valueFormat && !supportsValueFormat(query, field, component.valueFormat, component.type === "chart")) {
        context.addIssue({ code: "custom", path: [...path, "valueFormat"], message: "显示格式与统计口径不匹配。" })
    }
    if (component.type === "chart" && component.xFormat && !supportsValueFormat(query, component.xField, component.xFormat)) {
        context.addIssue({ code: "custom", path: [...path, "xFormat"], message: "横轴格式与字段不匹配。" })
    }
    if (component.fieldLabels) {
        const allowed = statisticFields(component, query)
        if (component.fieldLabels.some(({ field }) => !allowed.has(field))) {
            context.addIssue({ code: "custom", path: [...path, "fieldLabels"], message: "统计显示名只能对应当前展示中的字段。" })
        }
    }
    if (component.type === "metric" && !query.fields.includes(component.field)) {
        context.addIssue({ code: "custom", path: [...path, "field"], message: `Metric field is not in its query: ${component.field}` })
    }
    if (component.type === "chart" && (component.xField === component.yField ||
        !query.fields.includes(component.xField) || !query.fields.includes(component.yField))) {
        context.addIssue({ code: "custom", path, message: "图表需要绑定查询输出中的两个不同字段。" })
    }
}
