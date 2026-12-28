import { z } from "zod"
import { borrowLayoutSchema } from "../../../../shared/schemas/record-layout.js"
import { identifier } from "../../../../shared/schemas/workspace-query.js"
import { recordLayoutSchema } from "../../../../shared/schemas/workspace-blocks/record-view.js"

const group = recordLayoutSchema.shape.sections.unwrap().element
const titleRef = z.int().min(1).max(20).describe("使用当前组件在本轮提供的分组序号，从 1 开始。")
export const recordEditSchema = z.discriminatedUnion("kind", [
    z.strictObject({
        kind: z.literal("place"), field: identifier,
        area: z.enum(["title", "subtitle", "status", "emphasis", "section"]),
        titleRef: titleRef.optional(), before: identifier.optional().describe("插入该区域的指定字段前。省略则排在末尾。"),
    }).refine(edit => (edit.area === "section") === !!edit.titleRef &&
        (!edit.before || edit.area === "section" || edit.area === "emphasis")),
    z.strictObject({ kind: z.literal("remove"), field: identifier }),
    z.strictObject({ kind: z.literal("section"), titleRef, title: group.shape.title.optional(), columns: group.shape.columns.optional() })
        .refine(change => !!change.title || !!change.columns),
    z.strictObject({ kind: z.literal("removeSection"), titleRef }),
    borrowLayoutSchema.extend({ kind: z.literal("borrow") }),
]).describe("仅修改卡片或列表的指定部分。借用其他组件的展示时必须逐个映射字段。")
export type RecordEdit = z.infer<typeof recordEditSchema>
