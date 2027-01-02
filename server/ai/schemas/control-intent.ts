import { z } from "zod"
import { workspaceControlSchema } from "../../../shared/schemas/workspace-blocks/layout.js"

// Tool inputs describe a user interaction. Only the server constructs a bound
// WorkspaceControl. Stored documents retain the full strict workspace schema.
const { field, label, operator, id, defaultValue } = workspaceControlSchema.shape
export const proposalControlSchema = z.strictObject({
    field: field.describe("查询结果筛选用输出名（含 SQL 别名）。筛选主表原始列时使用已在查询 inputs 中声明的列名。"),
    label: label.optional(),
    operator: operator.optional().describe("新控件必填。结合对话要求从字段支持的操作符中选择。仅保留已有控件的匹配方式时可省略。"),
    id: id.optional().describe("沿用已有控件或明确共享页面筛选时指定。新独立控件由系统分配。"),
    defaultValue: defaultValue.nullable().describe("编辑时省略沿用原默认值。仅明确要清除默认值时传 null。"),
})

// A reference selects only this recipient's field. The shared semantics are
// declared once in the same proposal and verified against every query.
export const pageFilterReference = z.strictObject({ ref: id, field: proposalControlSchema.shape.field })
export const proposalPageFilterSchema = z.union([proposalControlSchema, pageFilterReference])
