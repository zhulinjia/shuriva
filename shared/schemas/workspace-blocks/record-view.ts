import { z } from "zod"
import type { WorkspaceQuery } from "../workspace-query.js"
import { publicRule } from "../protocol-fields.js"
import { identifier } from "./common.js"
import { warningOperatorSchema } from "./warning.js"

const titleField = identifier
const recordSection = z.strictObject({
    title: z.string().trim().min(1).max(120),
    columns: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    fields: z.array(identifier).min(1).max(100),
})
export const recordLayoutSchema = z.strictObject({
    titleField,
    subtitleField: identifier.optional(),
    statusField: identifier.optional(),
    emphasis: z.array(identifier).min(1).max(4).optional(),
    sections: z.array(recordSection).max(20).optional()
        .describe("省略时继承其余可见列及分组。指定时仅显示标题区、重点和列出的分组，空数组不显示其他字段。"),
})
const uniqueFields = (view: z.infer<typeof recordLayoutSchema>) => {
    const fields = layoutBindings(view).map(binding => binding.field)
    return new Set(fields).size === fields.length
}
const uniqueRule = publicRule("卡片和列表的标题、副标题、状态、重点和分组不能重复使用同一字段。")
export const recordViewSchema = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("list"), ...recordLayoutSchema.shape }).refine(uniqueFields, uniqueRule),
    z.strictObject({ kind: z.literal("cards"), ...recordLayoutSchema.shape }).refine(uniqueFields, uniqueRule),
    z.strictObject({ kind: z.literal("timeline"), titleField, dateField: identifier }),
    z.strictObject({ kind: z.literal("kanban"), titleField, groupField: identifier }),
    z.strictObject({ kind: z.literal("calendar"), titleField, dateField: identifier }),
    z.strictObject({ kind: z.literal("pivot"), rowField: identifier, columnField: identifier, valueField: identifier }),
    z.strictObject({ kind: z.literal("insight"), valueField: identifier }),
    z.strictObject({ kind: z.literal("alert"), valueField: identifier, operator: warningOperatorSchema, threshold: z.number() }),
    z.strictObject({ kind: z.literal("tree"), titleField, idField: identifier, parentField: identifier }),
])
export type RecordView = z.infer<typeof recordViewSchema>
export type RecordLayout = Extract<RecordView, { kind: "cards" | "list" }>

export const recordViewModes = {
    table: { scope: "pageRows", description: "默认表格，按查询输出自动列出本页可见列。" },
    cards: { scope: "pageRows", description: "本页卡片，省略 sections 继承其余可见列，空数组只展示显式位置。" },
    list: { scope: "pageRows", description: "本页列表，省略 sections 继承其余可见列，空数组只展示显式位置。" },
    timeline: { scope: "pageRows", description: "按查询顺序展示本页记录及时间，不自动按时间排序。" },
    kanban: { scope: "pageRows", description: "按分组列组织本页记录，组内保持查询顺序。" },
    calendar: { scope: "pageMonth", description: "展示本页所选月份，日期缺失或无法识别的记录单列。" },
    tree: { scope: "pageTree", description: "按本页父子关系展示，可折叠，缺失上级的记录独立列出。" },
    alert: { scope: "pageMatches", description: "只展示本页命中阈值的记录。" },
    insight: { scope: "pageSummary", description: "只展示本页有效数值的最小值、最大值和平均值。" },
    pivot: { scope: "pagePivot", description: "按查询已聚合的两个维度展示本页交叉值，不再次汇总。" },
} as const satisfies Record<"table" | RecordView["kind"], { scope: string; description: string }>

export function recordPageActions(view: RecordView | undefined, available: boolean) {
    const fullPage = available && recordViewModes[view?.kind ?? "table"].scope === "pageRows"
    return {
        fullPage,
        allowPageOrder: fullPage && view?.kind !== "kanban",
        allowRowEdit: fullPage && (!view || view.kind === "list" || view.kind === "cards"),
    }
}

// Paths refer to registered roles only. Section labels and alert values stay local.
type Binding = { field: string; path: [string, ...(string | number)[]] }
function layoutBindings(view: z.infer<typeof recordLayoutSchema>) {
    const bindings: Binding[] = [{ field: view.titleField, path: ["titleField"] }]
    if (view.subtitleField) bindings.push({ field: view.subtitleField, path: ["subtitleField"] })
    if (view.statusField) bindings.push({ field: view.statusField, path: ["statusField"] })
    view.emphasis?.forEach((field, index) => bindings.push({ field, path: ["emphasis", index] }))
    view.sections?.forEach((section, index) => section.fields.forEach((field, slot) =>
        bindings.push({ field, path: ["sections", index, "fields", slot] })))
    return bindings
}

export function recordViewBindings(view: RecordView): Binding[] {
    switch (view.kind) {
        case "cards": case "list": return layoutBindings(view)
        case "timeline": case "calendar": return [{ field: view.titleField, path: ["titleField"] }, { field: view.dateField, path: ["dateField"] }]
        case "kanban": return [{ field: view.titleField, path: ["titleField"] }, { field: view.groupField, path: ["groupField"] }]
        case "pivot": return [{ field: view.rowField, path: ["rowField"] }, { field: view.columnField, path: ["columnField"] },
            { field: view.valueField, path: ["valueField"] }]
        case "tree": return [{ field: view.titleField, path: ["titleField"] }, { field: view.idField, path: ["idField"] },
            { field: view.parentField, path: ["parentField"] }]
        case "insight": case "alert": return [{ field: view.valueField, path: ["valueField"] }]
    }
}

export function recordLayoutFields(view: RecordView): string[] {
    return recordViewBindings(view).map(binding => binding.field)
}

// Feed the columns available in table mode, after visibility and ordering.
// The current presentation must not change what switching back to the table restores.
export function recordPresentation(view: RecordView | undefined, tableFields: readonly string[]) {
    const kind = view?.kind ?? "table"
    const { scope } = recordViewModes[kind]
    const bindings = view ? recordViewBindings(view) : []
    const allowed = new Set(tableFields)
    const available = !!tableFields.length && bindings.every(binding => allowed.has(binding.field))
    const layout = view?.kind === "cards" || view?.kind === "list"
    const fields = !available ? [] : layout || kind === "insight" || kind === "pivot"
        ? bindings.map(binding => binding.field) : [...tableFields]
    if (available && layout && !view.sections) {
        const used = new Set(fields)
        fields.push(...tableFields.filter(field => !used.has(field)))
    }
    return { kind, scope, bindings, fields, available, ...recordPageActions(view, available) }
}

export function recordVisibleFields(view: RecordView | undefined, visible: readonly string[]): string[] {
    return recordPresentation(view, visible).fields
}

export const viewLabels = {
    list: "列表", cards: "卡片", timeline: "时间线", tree: "树形", kanban: "看板",
    calendar: "日历", insight: "本页洞察", alert: "预警", pivot: "透视表",
} satisfies Record<RecordView["kind"], string>

export function validRecordView(view: RecordView, query: WorkspaceQuery) {
    if (!recordLayoutFields(view).every(field => query.fields.includes(field))) return false
    if (view.kind === "tree" && view.idField === view.parentField) return false
    if (view.kind === "pivot") return view.rowField !== view.columnField && query.annotations?.dimensions?.length === 2 &&
        query.annotations?.dimensions.includes(view.rowField) && query.annotations?.dimensions.includes(view.columnField) &&
        !!query.annotations?.measures?.some(a => a.as === view.valueField)
    return true
}
