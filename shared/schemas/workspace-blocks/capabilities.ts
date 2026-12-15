import { countDisplayDefinitions } from "../../count-displays/registry.js"
import type { WorkspaceDocument } from "../workspace.js"
import { workspaceWidthSchema } from "./layout.js"
import { chartAnalysisSchema, chartAppearanceSchema, chartSchema, chartTimeSchema, chartTypeNames } from "./chart.js"
import { tableColumnFormats } from "./table.js"

type BlockType = WorkspaceDocument["components"][number]["type"]
type CountCapability = { description: string; displays: { type: string; description: string }[] }

export const workspaceBlockCapabilities = {
    table: `展示绑定查询的记录，支持排序和分页。v2 的 columns 可为输出字段设置 label 表头及 ${tableColumnFormats.join("、")} 格式。布局字段 width(64–800)、pin(left/right/none)、hidden、order(0–99)、wrap、align(left/center/right)、group、hint。保留至少一列原始字段可见。单独编辑列展示用 table.columns，调整排序或每页条数用 replace。`,
    detail: "默认展示绑定查询的首条记录。第二版可通过行绑定打开所选记录。",
    metric: "展示查询首行的字段值，包括汇总值。valueFormat 设置数值或日期格式。fieldLabels 设置统计字段显示名，不改变 field。",
    chart: `支持${Object.values(chartTypeNames).join("、")}。xField 为横轴，yField 为主指标，series 可绑定同一查询的 1–7 个额外数值指标，或用 splitBy 按另一分组维度拆分主指标。xFormat 设置横轴格式，valueFormat 设置主指标格式。fieldLabels 设置展示字段名称。仅当 xField 为 timeBucket.as 时可用 time 调整时间范围、粒度和缺失值处理。`,
    count: {
        description: "统计全部匹配记录。卡片 filters 仅限定自身统计范围；filtersFrom 可复用同一查询的表格筛选控件，两者同时生效。",
        displays: countDisplayDefinitions.map(({ type, description }) => ({ type, description })),
    },
    placeholder: "说明未支持的能力，无数据绑定。",
} satisfies Record<BlockType, string | CountCapability>

// Static vocabulary only. The server checks the visible document, source and binding for each use.
const common = ["rename", "move", "resize", "remove"] as const
const title = ["title"] as const
type Block = WorkspaceDocument["components"][number]
type Definition<K extends BlockType> = {
    operations: readonly string[]
    patch: readonly (keyof Extract<Block, { type: K }> & string)[]
}

export const editCapabilities = {
    table: { operations: [...common, "formatField", "displayRule", "columns", "controls", "appendFields"], patch: title },
    metric: { operations: [...common, "formatField", "labelFields"], patch: [...title, "field", "fieldLabels", "valueFormat"] },
    chart: {
        operations: [...common, "formatField", "labelFields", "addView", "changeView", "copy", "time", "series", "appearance", "analysis", "links"],
        patch: [...title, "chartType", "xField", "yField", "fieldLabels", "valueFormat", "xFormat", "time", "series", "splitBy",
            "appearance", "analysis", "links"],
    },
    count: { operations: [...common, "countFilters", "countDisplay"], patch: title },
    detail: { operations: common, patch: title },
    placeholder: { operations: common, patch: title },
} as const satisfies { [K in BlockType]: Definition<K> }

export type EditCapability = typeof editCapabilities[BlockType]["operations"][number]

export function supportsEdit(item: Block, operation: EditCapability) {
    if ("rowFrom" in item && item.rowFrom && (operation === "move" || operation === "resize")) return false
    const allowed: readonly string[] = editCapabilities[item.type].operations
    return allowed.includes(operation)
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
    widths: [...workspaceWidthSchema.options, "auto"],
    constraints: "仅限可见组件，行详情不独立布局。独立普通表格可追加已核实的字段。保存视图请在表格中操作。所有修改须经服务端校验。",
}

export function availableEdits(items: readonly Block[]) {
    return Object.fromEntries(items.map((item) => [
        item.id, editCapabilities[item.type].operations.filter((operation) => supportsEdit(item, operation)),
    ]))
}
