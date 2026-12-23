import { z } from "zod"
import { workspaceControlSchema } from "../../../shared/schemas/workspace-blocks/layout.js"

// Tool inputs describe a user interaction. Only the server constructs a bound
// WorkspaceControl. Stored documents retain the full strict workspace schema.
const { field, label, operator, id, defaultValue } = workspaceControlSchema.shape
export const queryControlSchema = z.strictObject({
    field,
    label: label.optional(),
    intent: z.enum(["search", "filter"]).optional().describe("搜索或筛选，具体匹配方式由字段能力决定。"),
    operator: operator.optional().describe("仅用户明确要求精确、包含或范围时指定。"),
})
export const proposalControlSchema = queryControlSchema.extend({
    id: id.optional().describe("沿用已有控件或明确共享页面筛选时指定。新独立控件由系统分配。"),
    defaultValue: defaultValue.nullable().describe("编辑时省略沿用原默认值。仅明确要清除默认值时传 null。"),
})
// A submitted full control may contain a redundant type. It never selects
// the database binding, and cannot add a capability to a field.
export const controlInputSchema = proposalControlSchema.extend({
    valueType: workspaceControlSchema.shape.valueType.optional(),
})

// A new local input owns no identity yet. Ignore an unusable scalar ID
// here only. Page links, existing controls and documents stay strict.
export const newLocalControlSchema = controlInputSchema.extend({
    id: z.union([id, z.number(), z.literal(""), z.null()]).optional(),
}).transform(({ id, ...rest }) => ({ ...rest, id: typeof id === "string" && id ? id : undefined }))
