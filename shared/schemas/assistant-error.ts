import { z } from "zod"
import { uuidSchema } from "./identifiers.js"

export const assistantErrorSchema = z.strictObject({
    traceId: uuidSchema,
    requestId: uuidSchema.optional(),
    error: z.string(),
    code: z.string(),
    stage: z.enum(["access", "input", "configuration", "sources", "model", "tool", "validation", "delivery", "internal"]),
    action: z.enum(["configure", "reselect", "refresh", "retry", "login", "narrow", "none"]),
    retryable: z.boolean(),
})
export type AssistantError = z.infer<typeof assistantErrorSchema>
