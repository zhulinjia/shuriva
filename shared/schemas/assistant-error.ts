import { MAX_DIALOGUE_REF } from "../assistant-limits.js"
import { assistantActivitySchema } from "./assistant-activity.js"
import { z } from "zod"
import { uuidSchema } from "./identifiers.js"

export const assistantErrorSchema = z.strictObject({
    traceId: uuidSchema,
    requestId: uuidSchema.optional(),
    dialogueRef: z.string().min(1).max(MAX_DIALOGUE_REF).optional(),
    activity: assistantActivitySchema.optional(),
    error: z.string(),
    code: z.string(),
    stage: z.enum(["access", "input", "configuration", "sources", "model", "tool", "validation", "delivery", "internal"]),
    action: z.enum(["configure", "reselect", "refresh", "retry", "login", "narrow", "none"]),
    retryable: z.boolean(),
})
export type AssistantError = z.infer<typeof assistantErrorSchema>
