export const templates = {
    users: { name: "新增用户", time: "注册时间", subject: "注册用户", measure: "按用户标识去重统计注册人数" },
    orders: { name: "订单数量", time: "下单时间", subject: "订单", measure: "按订单标识去重统计订单数" },
    revenue: { name: "实收金额", time: "收款时间", subject: "收款记录", measure: "按已确认的实收口径汇总金额，注明币种和单位" },
}
export const periods = { last7: "近 7 天", last30: "近 30 天", thisMonth: "本月", thisYear: "本年" }
export const intervals = { day: "按日", week: "按周", month: "按月" }
export const comparisons = { none: "不对比", previous: "与上期对比", year: "与上年同期对比" }

export type Template = {
    kind: keyof typeof templates
    period: keyof typeof periods
    unit: keyof typeof intervals
    compare: keyof typeof comparisons
}

export const initialTemplate: Template = { kind: "users", period: "last30", unit: "day", compare: "none" }

export function templateRequest(options: Template) {
    const { kind, period, unit, compare } = options
    const item = templates[kind]
    const comparison = compare === "none" ? "" : "，" + comparisons[compare]
    return [
        "以" + item.time + "为准，查看" + periods[period] + "的" + item.subject + "。" + item.measure + "。",
        intervals[unit] + "展示趋势折线图" + comparison + "。",
        "如果数据来源或统计口径不明确，请先向我确认。",
    ].join("")
}

export function detailRequest(kind: Template["kind"]) {
    return "给刚建的折线图添加点击明细，在侧边栏查看所选时段的" + templates[kind].subject + "，保持其他组件不变。"
}
