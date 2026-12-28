import { publicRule } from "../protocol-fields.js"
import { periodSchema } from "../time-range.js"
import { recordViewSchema } from "./record-view.js"
import { recordFormSchema } from "../database.js"
import { displayPlanSchema } from "./display-plan.js"
import { layoutShape, workspaceControlSchema } from "./layout.js"
import { tableViewsSchema } from "./table-views.js"
import { z } from "zod"
import { compatibleScale, formatOptionsShape } from "./table-format.js"
import { componentTitle, identifier } from "./common.js"
import { uuidSchema } from "../identifiers.js"

export const tableSchema = z
    .object({ id: identifier, type: z.literal("table"), title: componentTitle, queryId: identifier, period: periodSchema.optional() })
    .strict()
    .describe("展示绑定查询的记录列表。")

export type WorkspaceControl = z.infer<typeof workspaceControlSchema>

// The model supplies only the component and relation IDs. The server snapshots the authorized mapping.
export const rowsReferenceSchema = z.strictObject({ componentId: identifier, relationId: uuidSchema })
const rowsBindingSchema = rowsReferenceSchema.extend({
    keyField: identifier,
    childField: identifier,
    keyType: z.enum(["integer", "text"]),
    mappingFingerprint: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
})

export { tableColumnFormats } from "./table-format.js"
const publicColumn = z.strictObject({
    field: identifier.describe("查询 fields 中的原始输出名，不可改成显示标题。"),
    label: z.string().trim().min(1).max(120).optional().describe("表头显示文字，不改变查询绑定。"),
    ...formatOptionsShape,
    width: z.number().int().min(64).max(800).optional(),
    order: z.number().int().min(0).max(99).optional(),
    pin: z.enum(["left", "right", "none"]).optional(),
    hidden: z.boolean().optional(),
    wrap: z.boolean().optional(),
    align: z.enum(["left", "center", "right"]).optional(),
    group: z.string().trim().max(80).optional(),
    hint: z.string().trim().max(240).optional(),
}).refine((item) => !item.format || compatibleScale(item), publicRule("显示单位与列格式不匹配。"))
    .refine(({ field: _field, ...settings }) => Object.values(settings).some((value) => value !== undefined), publicRule("请提供列展示配置。"))
const tableColumnSchema = publicColumn.safeExtend({ displayPlan: displayPlanSchema.optional() })
export const proposalColumnsSchema = z.array(publicColumn).min(1).max(100)
    .refine((items) => new Set(items.map(({ field }) => field)).size === items.length, publicRule("每个字段只能有一项展示配置。"))
export type WorkspaceTableColumn = z.infer<typeof tableColumnSchema>
export const tableColumnsSchema = z.array(tableColumnSchema).min(1).max(100)
    .refine((items) => new Set(items.map(({ field }) => field)).size === items.length, publicRule("每个字段只能有一项展示配置。"))

export const interactiveTable = tableSchema
    .extend({
        ...layoutShape,
        recordView: recordViewSchema.optional(),
        form: recordFormSchema.optional(),
        columns: tableColumnsSchema.optional(),
        views: tableViewsSchema.optional(),
        controls: z.array(workspaceControlSchema).max(8).optional(),
        rowsFrom: rowsBindingSchema.optional(),
    })
    .describe("展示列表，可按字段添加运行时筛选控件。")

export const proposalTable = interactiveTable.omit({ views: true }).extend({
    columns: proposalColumnsSchema.optional(), rowsFrom: rowsReferenceSchema.optional(),
})
