import { apiRestrictsEdit } from "./api-features.js"
import { countDisplayDefinitions } from "../../count-displays/registry.js"
import { canInspect, ownedBlocks, ownedTable } from "../../workspace-subviews.js"
import { hasRowIdentity } from "../workspace-query.js"
import type { WorkspaceDocument } from "../workspace.js"
import { workspaceWidthSchema } from "./layout.js"
import { chartAnalysisSchema, chartAppearanceSchema, chartSchema, chartTimeSchema, chartTypeNames } from "./chart.js"
import { tableColumnFormats } from "./table.js"
import { recordLayoutFields } from "./record-view.js"
import { isRecordTable, layoutSources } from "../../record-layout.js"

type BlockType = WorkspaceDocument["components"][number]["type"]
type CountCapability = { description: string; displays: { type: string; description: string }[] }

export const workspaceBlockCapabilities = {
    table: `展示绑定查询的记录，支持排序和分页。非 API 查询的 recordView 可按列表、卡片、时间线、树形、看板、日历、透视表、本页洞察或阈值预警呈现。列表 list 和卡片 cards 必填 titleField，可用 subtitleField、statusField、emphasis 和 sections 排列可见字段。独立普通表的 form 可配置增删改入口，编辑需指定 updateEntry（row、toolbar 或 both），每次必须预检和人工确认。columns 可为输出字段设置 label 表头及 ${tableColumnFormats.join("、")} 格式。布局字段 width(64–800)、pin(left/right/none)、hidden、order(0–99)、wrap、align(left/center/right)、group、hint。保留至少一列原始字段可见。用 table.columns 编辑列展示，追加查询字段须单独提交，调整排序或每页条数用 replace。`,
    detail: "默认展示绑定查询的首条记录。可通过行绑定打开所选记录，用 sections 分组并设置显示名和格式。",
    metric: "展示查询首行的字段值，包括汇总值。period 按源字段限定本卡的时间范围。kpi 提供进度、基准对比和预警。专属明细通过子视图打开。valueFormat 设置数值或日期格式。fieldLabels 设置统计字段显示名，不改变 field。",
    chart: `支持${Object.values(chartTypeNames).join("、")}。xField 为横轴，yField 为主指标，series 可绑定同一查询的 1–7 个额外数值指标，或用 splitBy 按另一分组维度拆分主指标。xFormat 设置横轴格式，valueFormat 设置主指标格式。fieldLabels 设置展示字段名称。仅当 xField 为 timeAxis.as 时可用 time 调整时间范围、粒度和缺失值处理。未指定 time.unit 时按范围自动选择粒度。`,
    count: {
        description: "统计全部匹配记录。kpi 提供进度、基准对比和预警。专属明细通过子视图打开。filters 为固定条件，period 按源字段限定时间范围。",
        displays: countDisplayDefinitions.map(({ type, description }) => ({ type, description })),
    },
    placeholder: "说明未支持的能力，无数据绑定。",
} satisfies Record<BlockType, string | CountCapability>

// Static vocabulary only. The server checks the visible document, source and binding for each use.
const common = ["pageFilters", "panel", "rename", "move", "resize", "remove"] as const
const title = ["title", "panel", "pageFilters"] as const
type Block = WorkspaceDocument["components"][number]

// Report only usable entry points in the configured view. A saved form can
// still apply after switching to the table or revealing its original fields.
export function recordEntryVisibility(item: Extract<Block, { type: "table" }>) {
    const view = item.recordView
    const hidden = new Set(item.columns?.filter(c => c.hidden).map(c => c.field))
    const fields = view ? recordLayoutFields(view) : []
    const layout = view?.kind === "cards" || view?.kind === "list"
    const full = !item.layout?.hidden && (!view || ["cards", "list", "kanban", "timeline"].includes(view.kind) &&
        !fields.some(field => hidden.has(field)))
    const canPrefill = item.form?.fields.every(({ field }) => field === item.form?.keyField ||
        !hidden.has(field) && (!layout || !view.sections || fields.includes(field)) &&
        !item.columns?.some(c => c.field === field && (c.displayPlan || layout && c.format === "maskedPhone")) &&
        !item.transforms?.some(t => t.target === field))
    return { toolbar: full, row: full && !!canPrefill && (!view || layout) }
}

type Definition<K extends BlockType> = {
    operations: readonly string[]
    patch: readonly (keyof Extract<WorkspaceDocument["components"][number], { type: K }> & string)[]
}

export const editCapabilities = {
    table: { operations: [...common, "period", "recordView", "form", "formatField", "displayRule", "columns", "controls", "addView", "addRowDetail"], patch: [...title, "period", "form", "recordView", "columns", "controls"] },
    metric: { operations: [...common, "kpi", "period", "formatField", "labelFields"], patch: [...title, "kpi", "period", "field", "fieldLabels", "valueFormat"] },
    chart: {
        operations: [...common, "period", "formatField", "labelFields", "addView", "changeView", "copy", "time", "series", "appearance", "analysis"],
        patch: [...title, "period", "chartType", "xField", "yField", "fieldLabels", "valueFormat", "xFormat", "time", "series", "splitBy",
            "appearance", "analysis"],
    },
    count: { operations: [...common, "countFilters", "countDisplay", "kpi", "period"], patch: [...title, "kpi", "period", "filters"] },
    detail: { operations: [...common, "period", "sections"], patch: [...title, "period", "sections"] },
    placeholder: { operations: ["rename", "move", "resize", "remove"], patch: ["title"] },
} as const satisfies { [K in BlockType]: Definition<K> }

export type EditCapability = typeof editCapabilities[BlockType]["operations"][number]

// Bind a private table through its owner only. The same column contract applies in either scope.
export function planningCapabilities(items: readonly Block[], document: WorkspaceDocument) {
    const available = availableEdits(items, document)
    return Object.fromEntries(items.map(item => {
        const operations: string[] = [...available[item.id]!]
        if (item.type === "table" && supportsEdit(item, "columns", document)) operations.push("tableColumns")
        if (item.type === "table" && isRecordTable(item, document.queries.find(q => q.id === item.queryId))) {
            const canBorrow = layoutSources(document, item.id).some(s => items.includes(s.item))
            if (item.recordView || canBorrow) operations.push("recordEdit")
            if (recordEntryVisibility(item).toolbar) operations.push("copy")
            if (canBorrow) operations.push("borrowLayout")
        }
        if (canInspect(item, document)) {
            const children = ownedBlocks(document, item.id)
            const table = ownedTable(document, item.id)
            if (!children.length || children.length === 1 && table) operations.push("subview")
            if (table && supportsEdit(table, "columns", document)) operations.push("tableColumns")
        }
        return [item.id, operations]
    }))
}

// Only inspect the visible document here. Field permissions and primary keys are checked against live metadata.
export function editRestriction(item: Block, operation: EditCapability, document?: WorkspaceDocument) {
    const query = item.type !== "placeholder" && document?.queries.find(q => q.id === item.queryId)
    if (query && query.api && apiRestrictsEdit(operation)) return "api"
    if (operation === "period" && item.type !== "placeholder" && (item.subview || item.type === "detail" && item.rowFrom ||
        item.type === "chart" && query && query.timeAxis?.as === item.xField)) return "unsupported"
    if (item.type === "table") {
        if (operation === "period" && (item.form?.operations.some(op => op !== "insert") ||
            document?.actions?.some(a => a.trigger.componentId === item.id && a.operation === "support.note.update"))) return "unsupported"
        if (item.form?.standalone && !["rename", "move", "resize", "remove", "panel", "form"].includes(operation)) return "unsupported"
        if ("rowsFrom" in item && item.rowsFrom && ["addView", "form", "addRowDetail", "move", "panel", "resize"].includes(operation)) return "unsupported"
        if (query && !hasRowIdentity(query)) {
            if (operation === "form") return "unsupported"
            if (operation === "addRowDetail") return "unsupported"
        }
    }
    if (item.type === "chart") {
        if (operation === "time" && query && query.timeAxis?.as !== item.xField) return "timeAxis"
        if (operation === "analysis" && item.transforms?.length) return "script"
    }
    if ("rowFrom" in item && item.rowFrom && (operation === "pageFilters" || operation === "panel" || operation === "move" || operation === "resize")) return "unsupported"
    const allowed: readonly string[] = editCapabilities[item.type].operations
    return allowed.includes(operation) ? undefined : "unsupported"
}

export function supportsEdit(item: Block, operation: EditCapability, document?: WorkspaceDocument) {
    return editRestriction(item, operation, document) === undefined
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
    if (aspect === "countFilters" && item.type === "count") return ["filters"]
    if (aspect === "series" && item.type === "chart") return ["series", "splitBy", "fieldLabels"]
    const fields: readonly string[] = editCapabilities[item.type].patch
    return fields.includes(aspect) ? [aspect] : []
}

export function allowsPatch(item: Block, patch: object) {
    const keys: readonly string[] = item.type === "table" && item.form?.standalone
        ? ["title", "panel", "form"] : editCapabilities[item.type].patch
    return Object.keys(patch).every((key) => keys.includes(key))
}

export const editCatalog = {
    blocks: editCapabilities,
    records: "普通记录组件按本轮能力使用 copy 复制、recordEdit 局部调整。具备 borrowLayout 时用 recordEdit 的 borrow 映射展示字段。",
    chartTypes: chartSchema.shape.chartType.options,
    chartAppearance: Object.keys(chartAppearanceSchema.shape),
    chartAnalysis: Object.keys(chartAnalysisSchema.shape),
    chartTime: {
        ranges: chartTimeSchema.shape.range.unwrap().options.map(option => option.shape.type.value),
        units: chartTimeSchema.shape.unit.unwrap().options,
        fill: chartTimeSchema.shape.fill.unwrap().options,
    },
    panels: "同组共用 panel.id、title、mode 和可选纯文本 text。mode 可取 group、collapse、dialog、drawer。组内 tab 按名称切换。",
    widths: [...workspaceWidthSchema.options, "auto"],
    constraints: "仅限可见组件，行详情不独立布局。调整查询字段须提交完整 SQL 并核实共享组件的输出绑定。所有修改须经服务端校验。",
}

export function availableEdits(items: readonly Block[], document?: WorkspaceDocument) {
    return Object.fromEntries(items.map((item) => [
        item.id, editCapabilities[item.type].operations.filter((operation) => supportsEdit(item, operation, document)),
    ]))
}
