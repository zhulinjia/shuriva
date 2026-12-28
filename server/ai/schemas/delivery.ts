import { z } from "zod"
import { taskEvidenceKindSchema } from "../../../shared/schemas/task-progress.js"
import { deliveryTargetSchema } from "./delivery-target.js"

export const deliveryTargetsSchema = z.array(deliveryTargetSchema).min(1).max(80)
    .refine(targets => {
        const counts = new Map<string, number>()
        for (const { taskId, kind, colors } of targets) {
            const count = (counts.get(taskId) ?? 0) + (kind === "dictionary" && colors === "distinct" ? 2 : 1)
            if (count > 40) return false
            counts.set(taskId, count)
        }
        return true
    }, { params: { publicReason: "每个事项最多 40 条证据，字典加区分色占两条。超出请拆分为独立事项。" } })
    .describe("按本轮任务 ID 声明要核实的实际组件与字段，多个条件各列一条。仅声明目标，不填写证据、业务值或状态。")

// A declaration belongs to the user turn. It is neither a database capability
// nor a stored edit plan. Only the model chooses the business requirements.
export const deliverySchema = z.strictObject({
    goal: z.enum(["create", "edit", "query", "mutation", "answer", "dictionary"])
        .describe("新建 create、修改工作台 edit、独立查询 query、待确认写入 mutation、答疑 answer、数据源显示名称或颜色纠正提案 dictionary。"),
    dictionaryStyle: z.enum(["labels", "original"]).optional().describe("新建默认复用数据源字典。明确只要译名选 labels，明确要原值选 original。"),
    requirements: z.array(z.strictObject({
        id: z.string().trim().min(1).max(64).optional().describe("延续或调整原事项用原 ID，新事项用新 ID，默认按顺序 t1、t2 等。"),
        requirement: z.string().trim().min(1).max(200).describe("一项用户需要的成果，不含工具步骤、原值或 SQL。"),
        proof: taskEvidenceKindSchema.optional().describe("多项工作台必填。筛选 control，翻译或去色 dictionary，配色 color。计行 count，展示数值列 metric。"),
    })).min(1).max(40).describe("按用户最新意图逐项列出本轮成果，保留有效的延续需求。"),
    allOrNothing: z.boolean().optional().describe("仅当用户明确要求全部同时完成才可交付时为 true。"),
}).superRefine(({ goal, requirements }, ctx) => {
    const ids = new Set<string>()
    for (const [index, item] of requirements.entries()) {
        if (item.id && ids.has(item.id)) ctx.addIssue({ code: "custom", path: ["requirements", index, "id"], message: "事项 ID 必须唯一。" })
        if (item.id) ids.add(item.id)
        if ((goal === "create" || goal === "edit") && requirements.length > 1 && !item.proof)
            ctx.addIssue({ code: "custom", path: ["requirements", index, "proof"], message: "多项工作台需求须逐项指定预期证据。" })
    }
})
export type Delivery = z.infer<typeof deliverySchema>

const id = z.string().trim().min(1).max(64)
const detail = z.string().trim().min(1).max(200)
export const reviewIdSchema = z.object({ taskId: id })
export const reviewItemSchema = z.discriminatedUnion("status", [
    z.strictObject({ taskId: id, status: z.literal("completed"), refs: z.array(z.string().min(1).max(16)).min(1).max(40) }),
    z.strictObject({ taskId: id, status: z.enum(["needs_input", "blocked", "alternative"]), reason: detail, suggestion: detail }),
    z.strictObject({ taskId: id, status: z.enum(["cancelled", "paused", "skipped"]) }),
])
export type ReviewItem = z.infer<typeof reviewItemSchema>
export const reviewSchema = z.strictObject({
    decision: z.enum(["deliver", "revise"]).describe("核对用户原话和事实。存在可修复遗漏用 revise。完整或已说明限制的可独立使用部分用 deliver。"),
    items: z.array(reviewItemSchema).min(1).max(40).describe("仅返回本次 expected 中每个 taskId 一项。受限项填写原因和下一步。"),
})

// Decode the envelope separately so one malformed item cannot discard its siblings.
export const reviewEnvelopeSchema = reviewSchema.extend({ items: z.array(z.unknown()).max(40) })

export function reviewFor(count: number) {
    return reviewSchema.extend({ items: reviewSchema.shape.items.length(count) })
}
