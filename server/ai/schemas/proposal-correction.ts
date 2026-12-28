import { z } from "zod"
import { sqlReadInputSchema, validateSqlSchema } from "./workspace-tool-input.js"

// Only recognized SQL definitions are projected back after rejection. Inputs
// and unrelated properties stay on the private proposal revision.
export const submittedReadSchema = sqlReadInputSchema.omit({ inputs: true })
    .extend({ limit: sqlReadInputSchema.shape.limit.removeDefault().optional() }).strip()
export const submittedStatementSchema = validateSqlSchema.strip()

// The executor resolves each path against the active server-side revision.
const path = z.array(z.union([z.string().min(1), z.int().nonnegative()])).min(1).max(16)
export const proposalCorrectionSchema = z.strictObject({
    revision: z.int().positive(),
    edits: z.array(z.discriminatedUnion("op", [
        z.strictObject({ op: z.literal("set"), path, value: z.unknown() }),
        z.strictObject({ op: z.literal("remove"), path }),
        z.strictObject({ op: z.literal("keep_declared"), path })
            .describe("仅用于 objects 中的完整 path。确认已声明属性足以表达需求后，保留它们的原值并舍弃未声明属性。不得附带 value。"),
    ])).min(1),
})
