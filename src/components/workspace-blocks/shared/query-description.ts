import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"

const operators = { eq: "=", ne: "≠", gt: ">", gte: "≥", lt: "<", lte: "≤", contains: "包含" }
const aggregates = { sum: "求和", avg: "求平均值", min: "取最小值", max: "取最大值", count: "计数" }

export function describeValue(value: unknown): string {
    if (value === undefined) return "未设置"
    if (value === null) return "空值"
    return typeof value === "string" ? `“${value}”` : JSON.stringify(value)
}

export function describeFilters(filters: WorkspaceQuery["filters"] = []) {
    return filters.map(({ field, operator, value }) => `${field} ${operators[operator]} ${describeValue(value)}`).join(" 且 ") || "无"
}

export function describeGrouping(query?: WorkspaceQuery) {
    if (!query) return ""
    const { distinct, fields, groupBy, timeBucket, having } = query
    const groups = groupBy?.map((field) => timeBucket?.as === field ? `${timeBucket.field}（按日）→ ${field}` : field)
    return [
        distinct && `按 ${fields.join("、")} 去重`,
        groups?.length && `按 ${groups.join("、")} 分组`,
        ...(query.aggregates ?? []).map(({ field, fn, as }) => `${field} ${aggregates[fn]} → ${as}`),
        having?.length && `汇总后筛选 ${describeFilters(having)}`,
    ].filter(Boolean).join(" · ")
}

export function describeChart(component: Extract<WorkspaceDocument["components"][number], { type: "chart" }>) {
    const { chartType, xField, yField } = component
    return `${chartType === "line" ? "折线图" : "柱状图"} · 横轴 ${xField} · 纵轴 ${yField}`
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
