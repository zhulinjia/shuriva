export const chartTypeNames = {
    line: "折线图", bar: "柱状图", horizontalBar: "条形图", area: "面积图", stackedBar: "堆叠柱状图",
    stackedArea: "堆叠面积图", combo: "组合图", pie: "饼图", donut: "环形图",
    scatter: "散点图", funnel: "漏斗图", heatmap: "热力图",
} as const
export type ChartType = keyof typeof chartTypeNames
