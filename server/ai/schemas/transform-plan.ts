import { z } from "zod"
import { transformSourceSchema, transformSpecSchema } from "../../../shared/schemas/browser-transform.js"
import { taskRequirementSchema } from "../../workspaces/editing/schemas/edit-plan.js"

const reference = z.string().regex(/^[A-Za-z0-9_-]{8}$/)
export const planTransformSchema = z.strictObject({
    targetRef: reference.describe("transformTargets 内要修改显示效果的字段 ref。目标字段自动作为输入。"),
    scope: transformSpecSchema.shape.scope,
    output: transformSpecSchema.shape.output,
    requirement: taskRequirementSchema,
    existingIntent: z.enum(["full_replacement", "preserve_unknown"]).optional()
        .describe("已有脚本时必填。只有用户提供完整独立算法才是 full_replacement。沿用未知逻辑或局部变化填 preserve_unknown。"),
})

export const repairTransformSchema = z.strictObject({
    source: transformSourceSchema.describe("完整同步函数源码，只使用规定的参数和返回约定。"),
})

export const writeTransformSchema = repairTransformSchema.partial().extend({
    question: z.string().trim().min(1).max(320).optional().describe("缺少必要业务含义时仅填写待澄清的问题。"),
}).refine(({ source, question }) => Boolean(source) !== Boolean(question),
    { params: { publicReason: "source 与 question 必须且只能提供一项。" } })
