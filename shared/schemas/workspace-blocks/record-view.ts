import { z } from "zod"
import type { WorkspaceQuery } from "../workspace-query.js"
import { identifier } from "./common.js"

const titleField = identifier
export const recordViewSchema = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("list"), titleField }),
    z.strictObject({ kind: z.literal("cards"), titleField }),
    z.strictObject({ kind: z.literal("timeline"), titleField, dateField: identifier }),
    z.strictObject({ kind: z.literal("kanban"), titleField, groupField: identifier }),
    z.strictObject({ kind: z.literal("calendar"), titleField, dateField: identifier }),
    z.strictObject({ kind: z.literal("pivot"), rowField: identifier, columnField: identifier, valueField: identifier }),
    z.strictObject({ kind: z.literal("insight"), valueField: identifier }),
    z.strictObject({ kind: z.literal("alert"), valueField: identifier, operator: z.enum(["lt", "gt"]), threshold: z.number() }),
    z.strictObject({ kind: z.literal("tree"), titleField, idField: identifier, parentField: identifier }),
])
export type RecordView = z.infer<typeof recordViewSchema>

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
    const fields = Object.entries(view).filter(([key]) => key.endsWith("Field"))
    if (!fields.every(([, field]) => query.fields.includes(String(field)))) return false
    if (view.kind === "tree" && view.idField === view.parentField) return false
    if (view.kind === "pivot") return view.rowField !== view.columnField && query.groupBy?.length === 2 &&
        query.groupBy.includes(view.rowField) && query.groupBy.includes(view.columnField) &&
        !!query.aggregates?.some(a => a.as === view.valueField)
    return true
}
