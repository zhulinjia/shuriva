import { componentTitle, identifier } from "./common.js"
import { z } from "zod"

const label = z.string().trim().min(1).max(120)
const positive = z.number().positive()
const align = z.enum(["start", "center", "end", "stretch"])
const gap = z.number().nonnegative()
const size = {
    weight: positive.optional(),
    basis: positive.optional(),
    height: positive.optional(),
    tab: label.optional(),
}
const container = {
    direction: z.enum(["vertical", "horizontal"]),
    gap: gap.optional(),
    align: align.optional(),
    wrap: z.boolean().optional(),
    filtersBeforeId: identifier.nullish(),
}
export const layoutComponentSchema = z.strictObject({ type: z.literal("component"), componentId: identifier, ...size })
const panel = z.strictObject({
    type: z.literal("panel"), id: identifier, ...size, title: label,
    mode: z.enum(["group", "collapse", "drawer", "dialog"]),
    text: z.string().trim().min(1).max(1000).optional(),
})
const group = z.strictObject({ type: z.literal("container"), id: identifier, ...size, ...container })
export type LayoutContainer = z.infer<typeof group> & { children: LayoutNode[] }
export type LayoutPanel = z.infer<typeof panel> & { children: LayoutNode[] }
export type LayoutNode = LayoutContainer | LayoutPanel | z.infer<typeof layoutComponentSchema>

// Check the untrusted tree iteratively before entering the recursive Zod parser.
// Bound parser stack use, not the count of components per row or their proportions.
function safeDepth(input: unknown) {
    const pending = [{ input, depth: 0 }]
    while (pending.length) {
        const { input: item, depth } = pending.pop()!
        if (depth > 64) return false
        if (item && typeof item === "object" && "children" in item && Array.isArray(item.children)) {
            for (const child of item.children) pending.push({ input: child, depth: depth + 1 })
        }
    }
    return true
}
const guard = z.unknown().refine(safeDepth, "嵌套超过布局解析器的安全深度，请简化容器。")
const children: z.ZodType<LayoutNode[]> = z.lazy(() => z.array(node))
const node: z.ZodType<LayoutNode> = z.discriminatedUnion("type", [
    layoutComponentSchema, group.extend({ children }), panel.extend({ children }),
])
export const layoutNodeSchema = guard.pipe(node)
export const layoutContainerSchema = guard.pipe(group.extend({ children }))
export const layoutPatchSchema = z.strictObject({
    ...container, direction: container.direction.optional(),
    gap: gap.nullish(), align: align.nullish(), wrap: z.boolean().nullish(),
    weight: positive.nullish(), basis: positive.nullish(), height: positive.nullish(), tab: label.nullish(),
}).refine(changes => Object.keys(changes).length > 0, "请指定要修改的布局属性。")
export type LayoutPatch = z.infer<typeof layoutPatchSchema>
export const layoutOperationSchema = z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("layout.patch"), nodeId: identifier, changes: layoutPatchSchema }),
    z.strictObject({ type: z.literal("layout.move"), nodeId: identifier, parentId: identifier,
        beforeId: identifier.optional(), tab: label.optional() }),
    z.strictObject({ type: z.literal("layout.replace"), nodeId: identifier, layout: layoutNodeSchema }),
])
export type LayoutOperation = z.infer<typeof layoutOperationSchema>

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
    layout: z.strictObject({ hidden: z.literal(true) }).optional(),
}
