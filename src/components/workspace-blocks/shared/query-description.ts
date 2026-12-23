import { grainLabels } from "../../../../shared/time-grain.js"
import { chartTypeNames } from "../../../../shared/schemas/workspace-blocks/chart-types.js"
import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"

import type { StatisticLabels } from "@shared/schemas/workspace-blocks/statistic-labels"

export function displayField(field: string, labels?: StatisticLabels) {
    return labels?.find((item) => item.field === field)?.label ?? field
}

const operators = { eq: "=", ne: "≠", gt: ">", gte: "≥", lt: "<", lte: "≤", contains: "包含" }
export const aggregateLabels = { sum: "求和", avg: "求平均值", min: "取最小值", max: "取最大值", count: "计数", countDistinct: "去重计数", countRows: "统计行数" }

export function describeValue(value: unknown): string {
    if (value === undefined) return "未设置"
    if (value === null) return "空值"
    return typeof value === "string" ? `“${value}”` : JSON.stringify(value)
}

export function describeFilters(filters: WorkspaceQuery["filters"] = [], labels?: StatisticLabels) {
    return filters.map(({ field, operator, value }) => `${displayField(field, labels)} ${operators[operator]} ${describeValue(value)}`).join(" 且 ") || "无"
}

export function describeGrouping(query?: WorkspaceQuery, labels?: StatisticLabels, unit = query?.timeBucket?.unit && grainLabels[query.timeBucket.unit]) {
    if (!query) return ""
    const { distinct, fields, groupBy, timeBucket, having } = query
    const name = (field: string) => displayField(field, labels)
    const groups = groupBy?.map((field) => timeBucket?.as === field ? `${name(timeBucket.field)}（${unit ? "按" + unit : "自动粒度"}）→ ${name(field)}` : name(field))
    return [
        distinct && `按 ${fields.map(name).join("、")} 去重`,
        groups?.length && `按 ${groups.join("、")} 分组`,
        ...(query.aggregates ?? []).map(({ field, fn, as }) =>
            `${fn === "countRows" ? "" : name(field) + " "}${aggregateLabels[fn]} → ${name(as)}`),
        having?.length && `汇总后筛选 ${describeFilters(having, labels)}`,
    ].filter(Boolean).join(" · ")
}

export function describeChart(component: Extract<WorkspaceDocument["components"][number], { type: "chart" }>) {
    const { chartType, xField, yField } = component
    const x = component.appearance?.xTitle ?? displayField(xField, component.fieldLabels)
    const y = component.appearance?.yTitle ?? displayField(yField, component.fieldLabels)
    const kind = chartTypeNames[chartType]
    if (chartType === "horizontalBar") return `条形图 · 分类 ${x} · 数值 ${y}`
    if (["pie", "donut", "funnel"].includes(chartType)) return `${kind} · 分类 ${x} · 数值 ${y}`
    if (component.splitBy) return `${kind} · 按 ${displayField(component.splitBy, component.fieldLabels)} 分组 · ${x} / ${y}`
    return `${kind} · 横轴 ${x} · 纵轴 ${y}${component.series ? " 等 " + (component.series.length + 1) + " 项" : ""}`
}

export function describeRowsFrom(document: WorkspaceDocument, component: WorkspaceDocument["components"][number]) {
    if (!("rowsFrom" in component) || !component.rowsFrom) return ""
    const { componentId, keyField, childField } = component.rowsFrom
    const parent = document.components.find((item) => item.id === componentId)
    if (parent?.type !== "table") return ""
    const from = document.queries.find((query) => query.id === parent.queryId)
    const to = document.queries.find((query) => query.id === component.queryId)
    return `跟随「${parent.title}」选中的行（${from?.table}.${keyField} → ${to?.table}.${childField}）`
}
