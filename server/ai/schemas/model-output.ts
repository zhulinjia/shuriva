import { kpiSchema } from "../../../shared/schemas/workspace-blocks/statistics.js"
import { z } from "zod"
import { installedCountDisplaySchema } from "../../../shared/schemas/count-display.js"
import { countSchema } from "../../../shared/schemas/workspace.js"

export const connectionReplySchema = z.object({ ok: z.literal(true) }).strict()

export const countEditSchema = countSchema.pick({ title: true, filters: true }).partial().extend({
    kpi: kpiSchema.nullish(),
    period: countSchema.shape.period.nullable(),
    display: installedCountDisplaySchema.nullable().optional().describe("指定展示类型和属性，传 null 恢复普通计数展示。"),
}).refine((edit) => Object.keys(edit).length > 0, { message: "请提供需要变更的属性。" })

const reference = z.string().min(1).max(64)
const text = z.string().trim().min(1).max(8_000)
const modelBlockSchema = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("text"), text, refs: z.array(reference).max(8).default([]) }),
    z.strictObject({ kind: z.literal("evidence"), ref: reference }),
    z.strictObject({ kind: z.literal("draft"), ref: reference }),
    z.strictObject({
        kind: z.literal("question"),
        text,
        options: z.array(z.strictObject({
            label: z.string().trim().min(1).max(255),
            ref: reference.optional(),
        })).max(20).default([]),
    }),
])

const blocks = z.array(modelBlockSchema).min(1).max(16)
const tool = z.string().min(1).max(64)
const args = z.looseObject({})
export const finishTurnSchema = z.strictObject({ blocks })

const call = z.strictObject({ kind: z.literal("call"), tool, args })
export const modelStepSchema = z.discriminatedUnion("kind", [
    call,
    finishTurnSchema.extend({ kind: z.literal("finish") }),
])
export type ModelStep = z.output<typeof modelStepSchema>

// Internal transport only. The single-step model protocol cannot request a batch.
export const metadataBatchSchema = z.strictObject({ kind: z.literal("metadata"), calls: z.array(call).min(2).max(8) })

// A single object at the wire root avoids provider restrictions on unions.
// The strict discriminated union above checks the conditional fields after decoding.
export const stepEnvelopeSchema = z.strictObject({
    kind: z.enum(["call", "finish"]),
    tool: tool.optional(),
    args: args.optional(),
    blocks: blocks.optional(),
})

// Claude's structured output grammar closes open objects. Encode just the
// selected tool's arguments as JSON, then validate them using the same registry.
export const structuredStepSchema = stepEnvelopeSchema.omit({ args: true }).extend({
    argsJson: z.string().max(100_000).optional().describe("仅调用工具时填写，对象参数序列化后的 JSON 字符串。"),
})

export const requiredCallSchema = call
export const requiredStructuredCallSchema = call.omit({ args: true }).extend({
    argsJson: structuredStepSchema.shape.argsJson.unwrap().describe("所选工具的对象参数，序列化为 JSON 字符串。"),
})
