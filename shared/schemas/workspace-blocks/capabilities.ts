import { apiRestrictsEdit } from "./api-features.js"
import { actionOperations } from "../../action-operations.js"
import { countDisplayDefinitions } from "../../count-displays/registry.js"
import { canInspect, ownedBlocks, ownedTable } from "../../workspace-subviews.js"
import { hasRowIdentity } from "../workspace-query.js"
import type { WorkspaceDocument } from "../workspace.js"
import { chartAnalysisSchema, chartAppearanceSchema, chartSchema, chartTimeSchema, chartTypeNames } from "./chart.js"
import { recordLayoutFields, recordPageActions } from "./record-view.js"
import { isRecordTable, layoutSources } from "../../record-layout.js"

type BlockType = WorkspaceDocument["components"][number]["type"]
type CountCapability = { description: string; displays: { type: string; description: string }[] }

export const chartInteractionHelp = "query.timeAxis 配合图表 time 切换粒度。单维分组新图用 component.chart 的 drilldown 打开所选分组明细，已有图用 component.update 修改 changes.drilldown。"

export const workspaceBlockCapabilities = {
    table: `展示绑定查询的记录，支持排序和分页。表格的 recordView 可按列表、卡片、时间线、树形、看板、日历、透视表、本页洞察或阈值预警呈现。列表 list 和卡片 cards 必填 titleField，可用 subtitleField、statusField、emphasis 和 sections 排列可见字段。独立数据库表的 form 可配置增删改入口，编辑需指定 updateEntry（row、toolbar 或 both），每次必须预检和人工确认。columns 可为输出字段设置 label 表头。展示值转换使用 plan_transform 生成脚本。布局字段 width(64–800)、pin(left/right/none)、hidden、order(0–99)、wrap、align(left/center/right)、group、hint。保留至少一列原始字段可见。自动展示输出列，差异用 component.update.changes.columns，改变输出用 query.replace，调整排序或每页条数用 replace。`,
    detail: "默认展示绑定查询的首条记录，取首条时请明确排序。数据库表可用已投影的单列主键绑定行详情。用 sections 分组并设置显示名。",
    metric: "展示查询首行的字段值，包括汇总值。kpi 提供进度、基准对比和预警。fieldLabels 设置统计字段显示名，不改变 field。可打开明细表。可按源日期或时间字段设置 period。",
    chart: `支持${Object.values(chartTypeNames).join("、")}。xField 为横轴，yField 为主指标，series 可绑定同一查询的 1–7 个额外数值指标，或用 splitBy 按另一分组维度拆分主指标。fieldLabels 设置展示字段名称。仅当 xField 为 timeAxis.as 时可用 time 调整时间范围、粒度和缺失值处理。未指定 time.unit 时按范围自动选择粒度。${chartInteractionHelp}`,
    count: {
        description: "数匹配查询结果行，与表格分页无关。分组后为组数，单行聚合的值用 metric。kpi 提供进度、基准对比和预警。filters 为固定条件。可打开明细表。可按源日期或时间字段设置 period。",
        displays: countDisplayDefinitions.map(({ type, description }) => ({ type, description })),
    },
} satisfies Record<Exclude<BlockType, "placeholder">, string | CountCapability>

// Static vocabulary only. The server checks the visible document, source and binding for each use.
const common = ["pageFilters", "rename", "move", "resize", "remove"] as const
const title = ["title", "pageFilters"] as const
type Block = WorkspaceDocument["components"][number]

// Report only usable entry points in the configured view. A saved form can
// still apply after switching to the table or revealing its original fields.
export function recordEntryVisibility(item: Extract<Block, { type: "table" }>) {
    const view = item.recordView
    const hidden = new Set(item.columns?.filter(c => c.hidden).map(c => c.field))
    const fields = view ? recordLayoutFields(view) : []
    const layout = view?.kind === "cards" || view?.kind === "list"
    const { fullPage: full, allowRowEdit } = recordPageActions(view, !item.layout?.hidden && !fields.some(field => hidden.has(field)))
    const canPrefill = item.form?.fields.every(({ field }) => field === item.form?.keyField ||
        !hidden.has(field) && (!layout || !view.sections || fields.includes(field)) &&
        !item.transforms?.some(t => t.target === field))
    return { toolbar: full, row: allowRowEdit && !!canPrefill }
}

type Definition<K extends BlockType> = {
    operations: readonly string[]
    patch: readonly (keyof Extract<WorkspaceDocument["components"][number], { type: K }> & string)[]
}

export const editCapabilities = {
    table: { operations: [...common, "period", "recordView", "form", "columns", "controls", "addView", "addRowDetail"], patch: [...title, "period", "form", "recordView", "columns", "controls"] },
    metric: { operations: [...common, "kpi", "period", "labelFields"], patch: [...title, "kpi", "period", "field", "fieldLabels"] },
    chart: {
        operations: [...common, "period", "labelFields", "addView", "changeView", "copy", "time", "series", "appearance", "analysis"],
        patch: [...title, "period", "chartType", "xField", "yField", "fieldLabels", "time", "series", "splitBy",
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
            document?.actions?.some(a => a.trigger.componentId === item.id && !actionOperations[a.operation].supportsPeriod))) return "unsupported"
        if (item.form?.standalone && !["rename", "move", "resize", "remove", "form"].includes(operation)) return "unsupported"
        if ("rowsFrom" in item && item.rowsFrom && ["addView", "form", "addRowDetail", "move", "resize"].includes(operation)) return "unsupported"
        if (query && !hasRowIdentity(query)) {
            if (operation === "form") return "unsupported"
            if (operation === "addRowDetail") return "unsupported"
        }
    }
    if (item.type === "chart") {
        if (operation === "time" && query && query.timeAxis?.as !== item.xField) return "timeAxis"
    }
    if ("rowFrom" in item && item.rowFrom && (operation === "pageFilters" || operation === "move" || operation === "resize")) return "unsupported"
    const allowed: readonly string[] = editCapabilities[item.type].operations
    return allowed.includes(operation) ? undefined : "unsupported"
}

export function supportsEdit(item: Block, operation: EditCapability, document?: WorkspaceDocument) {
    return editRestriction(item, operation, document) === undefined
}

// Fields an edit may change. Query shape, bindings and additions require their own evidence checks.
export function updateProperties(item: Block, aspect: string): readonly string[] {
    if (aspect === "presentation") {
        const keys = ["title"]
        if (item.type === "metric" || item.type === "chart") keys.push("fieldLabels")
        if (item.type === "chart") keys.push("appearance")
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
        ? ["title", "form"] : editCapabilities[item.type].patch
    return Object.keys(patch).every((key) => keys.includes(key))
}

// The UI uses capability names. In model input show the corresponding
// operation or patch key, after restricting it to the selected target.
const operationKey: Record<string, string> = {
    rename: "changes.title", remove: "component.remove", resize: "layout.patch", move: "layout.move",
    addView: "component.derive", copy: "component.copy", changeView: "changes.chartType",
    subview: "changes.drilldown", addRowDetail: "changes.rowDetail", tableColumns: "columns.label",
    labelFields: "fields.label", borrowLayout: "changes.recordEdit", query: "query.replace",
}

export function operationKeys(entries: readonly string[], type: string) {
    const keys = entries.flatMap(name => {
        if (type === "table" && name === "addView") return ["component.add (deriveFrom)"]
        if (name === "countDisplay") return []
        if (name === "countFilters") return ["changes.filters"]
        return [operationKey[name] ?? "changes." + name]
    })
    return [...new Set(keys)]
}

export const editCatalog = {
    blocks: Object.fromEntries(Object.entries(editCapabilities).map(([key, value]) => [key, {
        operations: operationKeys(value.operations, key), patch: value.patch,
    }])),
    records: "普通记录组件按本轮能力使用 component.copy 复制、changes.recordEdit 局部调整，借用布局时用 borrow 映射展示字段。",
    chartTypes: chartSchema.shape.chartType.options,
    chartAppearance: Object.keys(chartAppearanceSchema.shape),
    chartAnalysis: Object.keys(chartAnalysisSchema.shape),
    chartTime: {
        ranges: chartTimeSchema.shape.range.unwrap().options.map(option => option.shape.type.value),
        units: chartTimeSchema.shape.unit.unwrap().options,
        fill: chartTimeSchema.shape.fill.unwrap().options,
    },
    layout: "按需查 layout。根为 container，children 可嵌套 container、panel 或引用独立组件的 {type:'component',componentId}。" +
        "horizontal 按正权重 weight 分配空间，basis 是换行参考宽度。vertical 依次纵排。panel 可分组、折叠或弹出，子项可按 tab 分页。" +
        "layout.patch 改节点属性，layout.move 指定 parentId 和可选 beforeId，layout.replace 重排同一范围。叶节点用组件 ID 寻址。",
    constraints: "仅限可见组件，行详情不独立布局。调整查询字段须提交完整 SQL 并核实共享组件的输出绑定。所有修改须经服务端校验。",
}

export function availableEdits(items: readonly Block[], document?: WorkspaceDocument) {
    return Object.fromEntries(items.map((item) => [
        item.id, editCapabilities[item.type].operations.filter((operation) => supportsEdit(item, operation, document)),
    ]))
}
