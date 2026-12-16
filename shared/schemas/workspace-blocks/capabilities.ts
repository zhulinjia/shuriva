import { countDisplayDefinitions } from "../../count-displays/registry.js"
import { isPlainRowsQuery } from "../workspace-query.js"
import { chartLinkSource, type WorkspaceDocument } from "../workspace.js"
import { workspaceWidthSchema } from "./layout.js"
import { chartAnalysisSchema, chartAppearanceSchema, chartSchema, chartTimeSchema, chartTypeNames } from "./chart.js"
import { tableColumnFormats } from "./table.js"

type BlockType = WorkspaceDocument["components"][number]["type"]
type CountCapability = { description: string; displays: { type: string; description: string }[] }

export const workspaceBlockCapabilities = {
    table: `展示绑定查询的记录，支持排序和分页。recordView 可按列表、卡片、时间线、树形、看板、日历、透视表、本页洞察或阈值预警呈现。独立普通表的 form 可配置增删改入口，每次必须预检和人工确认。v2 的 columns 可为输出字段设置 label 表头及 ${tableColumnFormats.join("、")} 格式。布局字段 width(64–800)、pin(left/right/none)、hidden、order(0–99)、wrap、align(left/center/right)、group、hint。保留至少一列原始字段可见。用 table.columns 编辑列展示，追加查询字段须单独提交，调整排序或每页条数用 replace。`,
    detail: "默认展示绑定查询的首条记录。第二版可通过行绑定打开所选记录，用 sections 分组并设置显示名和格式。",
    metric: "展示查询首行的字段值，包括汇总值。kpi 提供进度、基准对比、预警和明细。valueFormat 设置数值或日期格式。fieldLabels 设置统计字段显示名，不改变 field。",
    chart: `支持${Object.values(chartTypeNames).join("、")}。xField 为横轴，yField 为主指标，series 可绑定同一查询的 1–7 个额外数值指标，或用 splitBy 按另一分组维度拆分主指标。xFormat 设置横轴格式，valueFormat 设置主指标格式。fieldLabels 设置展示字段名称。仅当 xField 为 timeBucket.as 时可用 time 调整时间范围、粒度和缺失值处理。`,
    count: {
        description: "统计全部匹配记录。kpi 提供进度、基准对比、预警和明细。卡片 filters 仅限定自身统计范围；filtersFrom 可复用同一查询的表格筛选控件，两者同时生效。",
        displays: countDisplayDefinitions.map(({ type, description }) => ({ type, description })),
    },
    placeholder: "说明未支持的能力，无数据绑定。",
} satisfies Record<BlockType, string | CountCapability>

// Static vocabulary only. The server checks the visible document, source and binding for each use.
const common = ["pageFilters", "panel", "rename", "move", "resize", "remove"] as const
const title = ["title", "panel", "pageFilters"] as const
type Block = WorkspaceDocument["components"][number]
type Definition<K extends BlockType> = {
    operations: readonly string[]
    patch: readonly (keyof Extract<Extract<WorkspaceDocument, { version: 2 }>["components"][number], { type: K }> & string)[]
}

export const editCapabilities = {
    table: { operations: [...common, "recordView", "form", "formatField", "displayRule", "columns", "controls", "appendFields", "addView", "addRowDetail"], patch: [...title, "form", "recordView", "columns", "controls"] },
    metric: { operations: [...common, "kpi", "formatField", "labelFields"], patch: [...title, "kpi", "field", "fieldLabels", "valueFormat"] },
    chart: {
        operations: [...common, "formatField", "labelFields", "addView", "changeView", "copy", "time", "series", "appearance", "analysis", "links"],
        patch: [...title, "chartType", "xField", "yField", "fieldLabels", "valueFormat", "xFormat", "time", "series", "splitBy",
            "appearance", "analysis", "links"],
    },
    count: { operations: [...common, "countFilters", "countDisplay", "kpi"], patch: [...title, "kpi", "filters", "filtersFrom"] },
    detail: { operations: [...common, "sections"], patch: [...title, "sections"] },
    placeholder: { operations: ["rename", "move", "resize", "remove"], patch: ["title"] },
} as const satisfies { [K in BlockType]: Definition<K> }

export type EditCapability = typeof editCapabilities[BlockType]["operations"][number]

type Document = Extract<WorkspaceDocument, { version: 2 }>

// Only inspect the visible document here. Field permissions and primary keys are checked against live metadata.
export function supportsEdit(item: Block, operation: EditCapability, document?: Document) {
    const query = item.type !== "placeholder" && document?.queries.find(q => q.id === item.queryId)
    if (query && query.sql && operation === "pageFilters") return false
    if (item.type === "table") {
        if ("rowsFrom" in item && item.rowsFrom && ["addView", "form", "appendFields", "addRowDetail", "move", "panel", "resize"].includes(operation)) return false
        if (query && !isPlainRowsQuery(query)) {
            if (operation === "form" || operation === "appendFields") return false
            if (operation === "addRowDetail" && (query.sql || query.distinct || query.groupBy || query.aggregates || query.timeBucket)) return false
        }
        if (operation === "appendFields" && document?.actions?.some(a => a.trigger.componentId === item.id)) return false
    }
    if (item.type === "chart") {
        if (operation === "time" && query && query.timeBucket?.as !== item.xField) return false
        if (operation === "analysis" && item.transforms?.length) return false
        if (operation === "links" && document && !chartLinkSource(document, item)) return false
    }
    if ("rowFrom" in item && item.rowFrom && (operation === "pageFilters" || operation === "panel" || operation === "move" || operation === "resize")) return false
    const allowed: readonly string[] = editCapabilities[item.type].operations
    return allowed.includes(operation)
}

// Fields an edit may change. Query shape, bindings and additions require their own evidence checks.
export function updateProperties(item: Block, aspect: string): readonly string[] {
    if (aspect === "presentation") {
        const keys = ["title", "panel"]
        if (item.type === "metric" || item.type === "chart") keys.push("valueFormat", "fieldLabels")
        if (item.type === "chart") keys.push("xFormat", "appearance")
        if (item.type === "count" || item.type === "metric") keys.push("kpi")
        if (item.type === "count") keys.push("display")
        if (item.type === "detail") keys.push("sections")
        return keys
    }
    if (aspect === "countFilters" && item.type === "count") return ["filters", "filtersFrom"]
    if (aspect === "series" && item.type === "chart") return ["series", "splitBy", "fieldLabels"]
    const fields: readonly string[] = editCapabilities[item.type].patch
    return fields.includes(aspect) ? [aspect] : []
}

export function allowsPatch(item: Block, patch: object) {
    const keys: readonly string[] = editCapabilities[item.type].patch
    return Object.keys(patch).every((key) => keys.includes(key))
}

export const editCatalog = {
    blocks: editCapabilities,
    chartTypes: chartSchema.shape.chartType.options,
    chartAppearance: Object.keys(chartAppearanceSchema.shape),
    chartAnalysis: Object.keys(chartAnalysisSchema.shape),
    chartTime: {
        ranges: chartTimeSchema.shape.range.options,
        units: chartTimeSchema.shape.unit.unwrap().options,
        fill: chartTimeSchema.shape.fill.unwrap().options,
    },
    panels: "同组共用 panel.id、title、mode 和可选纯文本 text。mode 可取 group、collapse、dialog、drawer。组内 tab 按名称切换。",
    widths: [...workspaceWidthSchema.options, "auto"],
    constraints: "仅限可见组件，行详情不独立布局。支持 appendFields 的表格可追加已核实字段，保留共享组件原有的输出范围。所有修改须经服务端校验。",
}

export function availableEdits(items: readonly Block[], document?: Document) {
    return Object.fromEntries(items.map((item) => [
        item.id, editCapabilities[item.type].operations.filter((operation) => supportsEdit(item, operation, document)),
    ]))
}
