import { componentTitle, identifier } from "./common.js"
import { z } from "zod"

export const workspaceWidthSchema = z.enum(["full", "half", "third", "twoThirds", "quarter"])
const label = z.string().trim().min(1).max(120)
export const panelSchema = z.strictObject({
    id: identifier,
    title: label,
    mode: z.enum(["group", "collapse", "drawer", "dialog"]),
    tab: label.optional(),
    text: z.string().trim().min(1).max(1000).optional(),
})
export type WorkspacePanel = z.infer<typeof panelSchema>
export const workspaceControlSchema = z.strictObject({
    id: identifier,
    label: componentTitle,
    field: identifier.describe("绑定查询的输入字段。"),
    operator: z.enum(["contains", "eq", "range"]),
    valueType: z.enum(["text", "integer", "number", "boolean", "date"]),
    defaultValue: z.string().min(1).max(4000).optional().describe("仅用户明确指定的文本等值初始值。"),
})

export const subviewSchema = z.strictObject({
    ownerId: identifier,
    event: z.enum(["point", "inspect"]),
    mode: z.enum(["drawer", "dialog"]),
    title: label,
})
export type Subview = z.infer<typeof subviewSchema>

export const layoutShape = {
    subview: subviewSchema.optional().describe("组件私有子视图，独占查询，仅由所属业务块打开。"),
    pageFilters: z.array(workspaceControlSchema).min(1).max(8).optional().describe("跨组件共享筛选。同 id 共用一个输入，各自绑定真实字段。"),
    panel: panelSchema.optional().describe("同组共用 id、标题、模式和说明。配置 tab 可按名称分成标签页。"),
    layout: z.strictObject({
        width: workspaceWidthSchema.optional(),
        hidden: z.literal(true).optional(),
    }).refine(layout => layout.width || layout.hidden, "请选择组件宽度或隐藏组件。").optional(),
}
