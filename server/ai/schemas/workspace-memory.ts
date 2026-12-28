import { z } from "zod"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"
import { ruleContentSchema, savedRuleSchema, savedTaskSchema } from "../../../shared/schemas/workspace-memory.js"

export const suggestRuleSchema = z.strictObject({ rule: ruleContentSchema, replaces: uuidSchema.optional() })
export const storedMemorySchema = z.strictObject({
    purpose: z.literal("workspace-memory"),
    workspaceId: uuidSchema,
    revision: z.int().nonnegative(),
    tasks: z
        .array(
            savedTaskSchema.safeExtend({
                sourceIds: z.array(uuidSchema),
                stamp: z.string(),
                checks: z.array(z.string().nullable()),
            }),
        )
        .max(32),
    rules: z.array(savedRuleSchema.safeExtend({ stamp: z.string(), binding: z.string() })).max(128),
})
export type StoredMemory = z.infer<typeof storedMemorySchema>
