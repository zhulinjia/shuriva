import { z } from "zod"
import type { WorkspaceQuery } from "../workspace-query.js"
import { publicRule } from "../protocol-fields.js"
import { identifier } from "./common.js"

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
    const fields = layoutFields(view)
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
    z.strictObject({ kind: z.literal("alert"), valueField: identifier, operator: z.enum(["lt", "gt"]), threshold: z.number() }),
    z.strictObject({ kind: z.literal("tree"), titleField, idField: identifier, parentField: identifier }),
])
export type RecordView = z.infer<typeof recordViewSchema>
export type RecordLayout = Extract<RecordView, { kind: "cards" | "list" }>

function layoutFields(view: z.infer<typeof recordLayoutSchema>) {
    const fields = [view.titleField]
    if (view.subtitleField) fields.push(view.subtitleField)
    if (view.statusField) fields.push(view.statusField)
    if (view.emphasis) fields.push(...view.emphasis)
    for (const section of view.sections ?? []) fields.push(...section.fields)
    return fields
}

export function recordLayoutFields(view: RecordView): string[] {
    switch (view.kind) {
        case "cards": case "list": return layoutFields(view)
        case "timeline": case "calendar": return [view.titleField, view.dateField]
        case "kanban": return [view.titleField, view.groupField]
        case "pivot": return [view.rowField, view.columnField, view.valueField]
        case "tree": return [view.titleField, view.idField, view.parentField]
        case "insight": case "alert": return [view.valueField]
    }
}

// Card-only ordering never changes table columns, query projection or the set of authorized outputs.
export function recordVisibleFields(view: RecordView | undefined, visible: readonly string[]): string[] {
    if (view?.kind !== "cards" && view?.kind !== "list") return [...visible]
    const fields = layoutFields(view)
    const allowed = new Set(visible)
    if (fields.some(field => !allowed.has(field))) return []
    if (!view.sections) {
        const used = new Set(fields)
        fields.push(...visible.filter(field => !used.has(field)))
    }
    return fields
}

// The display script produces text. Never recover the original number or key
// from behind it to calculate an insight, select alerts or group a tree.
export function needsTableDisplay(view?: RecordView, transforms?: readonly { target: string }[]) {
    if (!view || !transforms?.length) return false
    if (view.kind === "tree") return transforms.some(t => t.target === view.idField || t.target === view.parentField)
    if (view.kind === "alert" || view.kind === "insight") return transforms.some(t => t.target === view.valueField)
    return false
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
