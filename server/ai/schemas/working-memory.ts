import { z } from "zod"
import { resultRecallSchema } from "./result-recall.js"

export const organizeContextSchema = z.strictObject({
    focus: z.array(resultRecallSchema.shape.refs.element).optional()
        .describe("本轮优先保留的公开资料 ref，空数组释放优先级。不会重新查询或扩大授权。"),
    notes: z.array(z.strictObject({
        kind: z.enum(["goal", "decision", "proposal", "open"]),
        text: z.string().trim().min(1),
    })).optional(),
}).refine(input => !!input.notes || !!input.focus, { params: { publicReason: "请提供 notes 或 focus。" } })

// Extract only the identifiers from a presented public description. Never
// retain its payload, inspection handles, API inputs or lookup arguments.
export const presentedDatasetSchema = z.object({
    sourceId: z.string(),
    name: z.string(),
    columns: z.array(z.object({ name: z.string() })),
})
