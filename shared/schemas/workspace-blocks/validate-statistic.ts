import { publicRule } from "../protocol-fields.js"
import type { z } from "zod"
import type { interactiveDocument } from "../workspace.js"
import type { WorkspaceQuery } from "../workspace-query.js"
import { isAdditiveAggregate, WORKSPACE_QUERY_FILTER_LIMIT } from "../workspace-query.js"
import { chartTypeIssue } from "./chart.js"
import { statisticFields } from "./statistic-labels.js"
import { bindingIssue } from "./validate-record.js"

type Statistic = Extract<z.infer<typeof interactiveDocument>["components"][number], { type: "chart" | "metric" }>

export function validateStatistic(component: Statistic, query: WorkspaceQuery, path: (string | number)[], context: z.RefinementCtx) {
    if (component.type === "chart") {
        const stats = component.analysis
        const aggregate = query.annotations?.measures?.find((item) => item.as === component.yField)
        if (stats && (
            ((stats.cumulative || stats.movingAverage) && query.timeAxis?.as !== component.xField) ||
            ((stats.cumulative || stats.share) && !isAdditiveAggregate(aggregate?.fn)))) {
            context.addIssue({ code: "custom", path: [...path, "analysis"], ...publicRule("仅普通求和或计数可累计、算占比。移动平均及累计需时间轴。") })
        }
        const issue = chartTypeIssue(component)
        if (issue) context.addIssue({ code: "custom", path: [...path, "chartType"], ...publicRule(issue) })
        const { series = [], splitBy, xField, yField } = component
        const axisReason = "图表需要绑定查询输出中的两个不同字段。"
        for (const axis of ["xField", "yField"] as const) {
            if (!query.fields.includes(component[axis])) context.addIssue(bindingIssue([...path, axis], "output_field", axisReason))
        }
        if (xField === yField) context.addIssue(bindingIssue(path, "chart_fields", axisReason))
        const keys = new Set([xField, yField])
        for (const [index, { field }] of series.entries()) {
            const missing = !query.fields.includes(field)
            if (missing || keys.has(field)) {
                context.addIssue(bindingIssue([...path, "series", index, "field"], missing ? "output_field" : "chart_fields",
                    "图表系列需要互不重复的查询输出。"))
            }
            keys.add(field)
        }
        if (splitBy && (series.length || keys.has(splitBy) || !query.fields.includes(splitBy) ||
            !query.annotations?.dimensions?.includes(splitBy) || !(query.annotations?.dimensions.includes(xField) || query.timeAxis?.as === xField))) {
            context.addIssue({ code: "custom", path: [...path, "splitBy"], ...publicRule("系列拆分需要另一个已输出的分组维度，且只支持一个数值指标。") })
        }
    }
    if (component.type === "chart" && component.time) {
        const { range } = component.time
        if ((range && query.filters.length > WORKSPACE_QUERY_FILTER_LIMIT - 2) || query.timeAxis?.as !== component.xField) {
            context.addIssue({ code: "custom", path: [...path, "time"], ...publicRule("时间设置需要日期分组横轴和有效区间。") })
        }
    }
    if (component.fieldLabels) {
        const allowed = statisticFields(component, query)
        if (component.fieldLabels.some(({ field }) => !allowed.has(field))) {
            context.addIssue({ code: "custom", path: [...path, "fieldLabels"], ...publicRule("统计显示名只能对应当前展示中的字段。") })
        }
    }
    if (component.type === "metric" && !query.fields.includes(component.field)) {
        context.addIssue(bindingIssue([...path, "field"], "output_field", "指标字段必须是该查询的输出列。"))
    }
}
