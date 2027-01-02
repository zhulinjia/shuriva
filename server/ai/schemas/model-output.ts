import { layoutPatchSchema } from "../../../shared/schemas/workspace-blocks/layout.js"
import { kpiSchema } from "../../../shared/schemas/workspace-blocks/statistics.js"
import { z } from "zod"
import { taskSubmissionSchema } from "../../../shared/schemas/task-progress.js"
import { installedCountDisplaySchema } from "../../../shared/schemas/count-display.js"
import { countSchema } from "../../../shared/schemas/workspace.js"

export const connectionReplySchema = z.object({ ok: z.literal(true) }).strict()

export const countEditSchema = countSchema.pick({ title: true, filters: true }).partial().extend({
    layout: z.strictObject({ weight: layoutPatchSchema.shape.weight, basis: layoutPatchSchema.shape.basis,
        height: layoutPatchSchema.shape.height }).refine(patch => Object.keys(patch).length > 0).optional().describe("仅改变当前计数卡的布局尺寸。"),
    kpi: kpiSchema.nullish(),
    period: countSchema.shape.period.nullable(),
    display: installedCountDisplaySchema.nullable().optional().describe("指定展示类型和属性，传 null 恢复普通计数展示。"),
}).refine((edit) => Object.keys(edit).length > 0, { message: "请提供需要变更的属性。" })

const reference = z.string().min(1).max(64)
const textBlock = z.strictObject({
    kind: z.literal("text"), text: z.string().trim().min(1).max(8_000),
    refs: z.array(reference).max(8).default([]),
})
const explanationBlock = textBlock.extend({ kind: z.literal("explanation") })
const evidenceBlock = z.strictObject({ kind: z.literal("evidence"), ref: reference })
const draftBlock = z.strictObject({ kind: z.literal("draft"), ref: reference })
const questionBlock = z.strictObject({
    kind: z.literal("question"),
    text: z.string().trim().min(1).max(320),
    options: z.array(z.strictObject({
        label: z.string().trim().min(1).max(255),
        ref: reference.optional(),
    })).max(20).default([]),
})

function blocksOf<T extends z.ZodType<{ kind: string }>>(block: T) {
    return z.array(block).min(1).max(16).superRefine((items, context) => {
        for (const kind of ["question", "draft", "explanation"]) {
            const first = items.findIndex(item => item.kind === kind)
            const repeated = items.findIndex((item, i) => i > first && item.kind === kind)
            if (repeated >= 0) context.addIssue({ code: "custom", path: [repeated, "kind"],
                params: { publicReason: "一次只能提交一个 " + kind + "。" } })
        }
    })
}

const blocks = blocksOf(z.discriminatedUnion("kind", [textBlock, evidenceBlock, questionBlock, draftBlock, explanationBlock]))
const replyBlocks = blocksOf(z.discriminatedUnion("kind", [textBlock, evidenceBlock, questionBlock, explanationBlock]))
const taskProgress = taskSubmissionSchema.optional()
export const finishTurnSchema = z.strictObject({ blocks, taskProgress })
export const replySchema = z.strictObject({ blocks: replyBlocks, taskProgress })

// No references, task claims or executable arguments on the final failure path.
export const failureExplanationSchema = z.strictObject({
    blocks: z.array(explanationBlock.omit({ refs: true })).length(1),
})
export const failureStepSchema = failureExplanationSchema.extend({ kind: z.literal("finish") })

const tool = z.string().min(1).max(64)
const args = z.looseObject({})
export const requiredCallSchema = z.strictObject({ kind: z.literal("call"), tool, args })
const finishOnly = finishTurnSchema.extend({ kind: z.literal("finish") })
const replyOnly = replySchema.extend({ kind: z.literal("finish") })
export const modelStepSchema = z.discriminatedUnion("kind", [
    requiredCallSchema,
    finishOnly,
])
export const replyStepSchema = z.discriminatedUnion("kind", [requiredCallSchema, replyOnly])
export type ModelStep = z.output<typeof modelStepSchema>

// Native parallel calls are transport input. Only metadata reads can run together.
export const metadataBatchSchema = z.strictObject({ kind: z.literal("metadata"), calls: z.array(requiredCallSchema).min(2) })

// A single object at the wire root avoids provider restrictions on unions.
// The strict discriminated union above checks conditional fields after decoding.
const argsJson = z.string().describe("仅调用工具时填写，对象参数序列化后的 JSON 字符串。")
export const structuredCallSchema = requiredCallSchema.omit({ args: true }).extend({ argsJson })
export const structuredStepSchema = structuredCallSchema.extend({
    kind: z.enum(["call", "finish"]), tool: tool.optional(), argsJson: argsJson.optional(), blocks: blocks.optional(), taskProgress,
})

// The structured adapter's optional-property budget includes nested fields.
// Only require empty arrays where omission already means []. Dependencies
// must remain optional: omission inherits them and [] explicitly clears them.
const structuredText = textBlock.extend({ refs: textBlock.shape.refs.removeDefault() })
const structuredExplanation = structuredText.extend({ kind: z.literal("explanation") })
const structuredQuestion = questionBlock.extend({ options: questionBlock.shape.options.removeDefault() })
const structuredBlocks = blocksOf(z.discriminatedUnion("kind", [
    structuredText, evidenceBlock, structuredQuestion, draftBlock, structuredExplanation,
]))
const structuredReply = blocksOf(z.discriminatedUnion("kind", [
    structuredText, evidenceBlock, structuredQuestion, structuredExplanation,
]))

export function decisionEnvelope(structured: boolean, finish: "normal" | "summary" | "explanation" | undefined,
    canCall: boolean, allowProgress = true) {
    if (finish === "explanation") return failureStepSchema
    if (!finish) return structured ? structuredCallSchema : requiredCallSchema
    const content = structured ? finish === "summary" ? structuredBlocks : structuredReply :
        finish === "summary" ? blocks : replyBlocks
    const progress = allowProgress ? { taskProgress } : {}
    if (!canCall) return z.strictObject({ kind: z.literal("finish"), blocks: content, ...progress })
    return z.strictObject({
        kind: structuredStepSchema.shape.kind, tool: tool.optional(),
        ...(structured ? { argsJson: argsJson.optional() } : { args: args.optional() }),
        blocks: content.optional(), ...progress,
    })
}
