import { chartInteractionHelp } from "../../shared/schemas/workspace-blocks/capabilities.js"

// These are synthetic model inputs, never sampled records, binding evidence or
// defaults. The executable parameter definitions stay in capability-contracts.
const table = { type: "table", id: "list", title: "记录", queryId: "rows" }
const chart = { type: "chart", id: "trend", title: "分组统计", queryId: "totals",
    chartType: "bar", xField: "category", yField: "total" }
const time = { range: { type: "rolling", count: 7, unit: "day" }, unit: "day" }
const timedChart = { ...chart, chartType: "line", xField: "day", time }

type Usage = { constraints: string; example: object }
const basics = new Map<string, Usage>([
    ["component.table", {
        constraints: "queryId 引用明细查询。columns.label 只改列标题，columns.field 和结果筛选绑定输出名。原始列筛选绑定 inputs 声明的列。controls 限本表，pageFilters 用于页面筛选。可用 section 分别查阅。",
        example: table,
    }],
    ["component.chart", {
        constraints: "xField 和数值 yField 绑定两个不同的查询输出。多指标用 series，按第二个维度拆分用 splitBy，两者互斥。分析用 analysis。" + chartInteractionHelp,
        example: chart,
    }],
    ["component.count", {
        constraints: "统计匹配条件的全部结果行，不受表格分页影响。分组查询按组计行，是否输出分组字段不改变组数。metric 取首行，单行聚合值用其输出别名。",
        example: { type: "count", id: "rowCount", title: "记录数", queryId: "rows" },
    }],
    ["component.metric", {
        constraints: "field 取查询首行的输出名，聚合表达式使用其唯一别名。",
        example: { type: "metric", id: "sum", title: "合计", queryId: "summary", field: "total" },
    }],
    ["component.detail", {
        constraints: "默认展示查询首行。新建时用 detail.rowFrom 绑定父表和已核实的单列主键，详情查询选出要查看的同源同表字段。行详情不放入独立布局。",
        example: { type: "detail", id: "record", title: "记录详情", queryId: "details", rowFrom: { componentId: table.id, keyField: "id" } },
    }],
    ["layout", {
        constraints: "普通纵排省略 layout。自定义时根节点为容器，叶节点通过 componentId 引用独立组件，每个独立组件放一次。容器和面板 id 不能与组件或其他节点重名。关联子表、行详情和私有子视图随所属组件显示，不单独放置。按可用宽度自动分配空间和换行。",
        example: { type: "container", id: "root", direction: "vertical", children: [
            { type: "component", componentId: "trend" }, { type: "component", componentId: "list" },
        ] },
    }],
])

type Setting = { owner: typeof table | typeof chart; constraints: string; changes: object }
const settings = new Map<string, Setting>([
    ["controls", {
        owner: table, changes: { controls: [{ field: "status", label: "状态", operator: "eq" }] },
        constraints: "新控件按字段支持的 controlOperators 指定 operator。筛选输出用输出名，预先筛选主表原始列时在查询 inputs 声明。仅文本等值可按用户明确要求预填。",
    }],
    ["pageFilters", {
        owner: table, changes: { pageFilters: [{ id: "byStatus", field: "status", label: "状态", operator: "eq" }] },
        constraints: "在每个接收组件上分别绑定实际字段。一处用 id 定义名称、运算和初始值，其他组件用 {ref:该 id,field:对应字段}。系统核实每个接收字段的类型，不与本地控件重名。",
    }],
    ["columns", {
        owner: table, changes: { columns: [{ field: "status", label: "状态", width: 140 }] },
        constraints: "每个输出字段至多一项，field 之外至少指定一个展示属性。label 不改变绑定。保留至少一列原始字段可见。",
    }],
    ["recordView", {
        owner: table, changes: { recordView: { kind: "cards", titleField: "name", statusField: "status",
            sections: [{ title: "详情", columns: 1, fields: ["region"] }] } },
        constraints: "卡片和列表需要 titleField。标题、副标题、状态、重点和分组使用不同的可见输出。省略 sections 继承其余可见列和分组。",
    }],
    ["chartType", {
        owner: chart, changes: { chartType: "combo", series: [{ field: "average", mark: "line" }] },
        constraints: "组合图需额外的折线或面积指标。热力图需 splitBy。堆叠图需多指标或拆分维度。饼图、环形图、漏斗图和散点图限单指标。",
    }],
    ["series", {
        owner: chart, changes: { series: [{ field: "average", mark: "line", axis: "right" }] },
        constraints: "额外数值列取自同一查询，与横轴及其他指标互不重复。统一用 fieldLabels 命名，不在 series 填 label。不能同时用 splitBy 或 analysis。堆叠图不支持右轴。",
    }],
    ["splitBy", {
        owner: chart, changes: { splitBy: "region" },
        constraints: "主指标只有一个，xField 是分组维度或时间轴，splitBy 绑定另一个已输出的分组维度。不可同时设置 series 或 analysis。",
    }],
    ["appearance", {
        owner: chart, changes: { appearance: { labels: true, grid: true } },
        constraints: "按图形和系列选用外观，如 smooth 仅适用曲线，饼图无网格。修改时按属性合并。",
    }],
    ["time", {
        owner: timedChart, changes: { time },
        constraints: "查询的 timeAxis.as 必须对应 xField。range 确定时间范围，unit 确定分组粒度，可省略 unit 自动选择。" + chartInteractionHelp,
    }],
    ["drilldown", {
        owner: chart, changes: { drilldown: { fields: ["category", "amount"], mode: "drawer" } },
        constraints: chartInteractionHelp + "图表 id 唯一，xField 为唯一分组维度，不用 splitBy。fields 用同表已核实的原始列，自动沿用筛选和点选范围。默认 drawer，居中用 dialog。",
    }],
    ["analysis", {
        owner: timedChart, changes: { analysis: { comparison: "previous" } },
        constraints: "分析限单指标折线、柱状、面积或条形图。同期对比须有 time.range，累计和移动平均需时间轴，这三者不能与排名或条形图共用。累计和占比限普通求和或计数。目标和预警值须由用户指定。",
    }],
])

function synthetic({ constraints, example }: Usage) {
    return { constraints, example: structuredClone(example), synthetic: true }
}

export function componentGuidance(contract: string, section?: string) {
    const basic = basics.get(contract)
    if (!section || contract === "layout") return basic && synthetic(basic)
    const update = contract === "operation.component.update" && section.startsWith("changes.")
    const add = contract === "operation.component.add" && section.startsWith("component.")
    const key = section.split(".")[update || add ? 1 : 0]!
    const setting = settings.get(key)
    if (!setting) return
    const { constraints, owner, changes } = setting
    if (update) return synthetic({ constraints, example: { type: "component.update", componentId: owner.id, changes } })
    if (add) return synthetic({ constraints, example: { type: "component.add", component: { ...owner, ...changes } } })
    if (basic && key === "pageFilters") return synthetic({ constraints, example: { ...basic.example, ...changes } })
    if (contract === "component." + owner.type) return synthetic({ constraints, example: { ...owner, ...changes } })
}
