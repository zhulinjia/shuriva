import { rangeLabel } from "../../../shared/calendar-days.js"
import { chartTimeUnits, grainLabels, type ChartTimeUnit } from "../../../shared/time-grain.js"
import { recentDays, shortcuts } from "../workspace-blocks/shared/time-shortcuts.js"

export const templates = {
    users: { name: "新增用户", time: "注册时间", subject: "注册用户", measure: "按用户标识去重统计注册人数" },
    orders: { name: "订单数量", time: "下单时间", subject: "订单", measure: "按订单标识去重统计订单数" },
    revenue: { name: "实收金额", time: "收款时间", subject: "收款记录", measure: "按已确认的实收口径汇总金额，注明币种和单位" },
}
export const periods = {
    weekSpan: rangeLabel(recentDays(7)), monthSpan: rangeLabel(recentDays(30)),
    month: rangeLabel(shortcuts.month), year: rangeLabel(shortcuts.year),
}
export const intervals = {
    auto: "自动",
    ...Object.fromEntries(chartTimeUnits.map(unit => [unit, "按" + grainLabels[unit]])) as Record<ChartTimeUnit, string>,
}
export const comparisons = { none: "不对比", previous: "与上期对比", year: "与上年同期对比" }

export type Template = {
    kind: keyof typeof templates
    period: keyof typeof periods
    unit: keyof typeof intervals
    compare: keyof typeof comparisons
}

export const initialTemplate: Template = { kind: "users", period: "monthSpan", unit: "auto", compare: "none" }

export function templateRequest(options: Template) {
    const { kind, period, unit, compare } = options
    const item = templates[kind]
    const comparison = compare === "none" ? "" : "，" + comparisons[compare]
    return [
        "以" + item.time + "为准，查看" + periods[period] + "的" + item.subject + "。" + item.measure + "。",
        (unit === "auto" ? "展示趋势折线图，自动选择时间粒度" : intervals[unit] + "展示趋势折线图") + comparison + "。",
        "如果数据来源或统计口径不明确，请先向我确认。",
    ].join("")
}

export function detailRequest(kind: Template["kind"]) {
    return "给刚建的折线图添加点击明细，在侧边栏查看所选时段的" + templates[kind].subject + "，保持其他组件不变。"
}
