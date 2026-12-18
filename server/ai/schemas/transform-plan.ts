import { z } from "zod"
import { transformSourceSchema, transformSpecSchema } from "../../../shared/schemas/browser-transform.js"

const reference = z.string().regex(/^[A-Za-z0-9_-]{8}$/)
export const planTransformSchema = z.strictObject({
    leaveSubview: z.literal(true).optional().describe("仅在用户明确要求离开当前明细并修改外部组件的显示脚本时提供。"),
    targetRef: reference.describe("transformTargets 内要修改显示效果的字段 ref。目标字段自动作为输入。"),
    scope: transformSpecSchema.shape.scope,
    output: transformSpecSchema.shape.output,
    existingIntent: z.enum(["full_replacement", "preserve_unknown"]).optional()
        .describe("已有脚本时必填。只有用户提供完整独立算法才是 full_replacement。沿用未知逻辑或局部变化填 preserve_unknown。"),
    discardEvidence: z.string().trim().min(1).max(320).optional()
        .describe("改变原有处理范围或返回类型时，逐字摘录用户明确放弃原逻辑的短语。用户要求保留时禁止填写。"),
})

export const writeTransformSchema = z.strictObject({
    source: transformSourceSchema.optional().describe("完整同步函数源码，只使用规定的参数和返回约定。"),
    question: z.string().trim().min(1).max(320).optional().describe("缺少必要业务含义时仅填写待澄清的问题。"),
}).refine(({ source, question }) => Boolean(source) !== Boolean(question))
