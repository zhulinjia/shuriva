import { z } from "zod"
import { dictionaryLimits } from "../../../shared/dictionary-limits.js"
import { fieldAnalysisSchema } from "../../../shared/schemas/datasource-metadata.js"
import { tableTones } from "../../../shared/schemas/workspace-blocks/table-format.js"

const targetRef = z.string().min(1).max(32)
const label = z.string().trim().min(1).max(100).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)
export const inspectFieldSchema = z.strictObject({
    targetRef, mode: z.enum(["distinct", "extended", "sample", "profile", "statistics"]).describe(
        `distinct 完整核对至多 ${dictionaryLimits.distinct} 项。allowExtended 才可选 extended，至多 ${dictionaryLimits.extended} 项。allowSample 可按需选 sample 隔离分析真实单列样本、profile 核对类型与长度、statistics 核对数值分布。scriptOnly 仅后三项，均非完整枚举。`),
    classification: fieldAnalysisSchema.pick({ sensitivity: true, dictionary: true }).required().optional()
        .describe("dictionaryHint=classify 且需建立字典时必填。仅依据结构和业务说明判断敏感性及是否适合稳定的分类展示。仅 normal 且 dictionary=true 才可补全。"),
    display: z.enum(["recommended", "labels", "distinct_colors", "refresh"]).optional()
        .describe("推荐展示、仅译名、缺少区分色时补色、检查新增值。已有可用译名和配色均直接复用。"),
    correction: z.strictObject({
        scope: z.enum(["workspace", "source"]).describe("局部纠正只改当前草稿。用户明确要求今后整个数据源都使用时才选 source，等待确认。"),
        current: label.describe("用户明确指出要纠正的原值或原译名。"),
        label: label.optional(), color: z.enum(tableTones).nullish(),
    }).refine(c => c.label !== undefined || c.color !== undefined).optional(),
})
export type InspectionInput = z.infer<typeof inspectFieldSchema>
export const shapeSelectionSchema = z.strictObject({
    representatives: z.array(z.int().nonnegative()).min(1).max(dictionaryLimits.turnValues),
})
export const applyFieldDictionarySchema = z.strictObject({
    targetRef,
    reusable: z.boolean().optional().describe("仅通用且含义明确的新增映射可标 true。临时样式、特定指令和不确定项都不可复用。"),
    mappings: z.array(z.strictObject({
        ref: z.string().min(1).max(32), label, color: z.enum(tableTones).nullish().describe("省略保留颜色，null 移除颜色。"),
    })).min(1).max(dictionaryLimits.extended),
})
