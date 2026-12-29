import { z } from "zod"
import { assistantToolLabels } from "../assistant-tool-labels.js"
import { toolResultDetailSchema } from "./assistant-activity.js"
import { assistantErrorSchema } from "./assistant-error.js"
import { uuidSchema } from "./identifiers.js"

export const assistantDiagnosticQuerySchema = z.strictObject({ traceId: uuidSchema.optional() })
const duration = z.int().nonnegative()
export const blockedReasonSchema = z.enum([
    "validation", "invalid_step", "invalid_reference", "missing_step", "missing_edit",
    "turn_limit", "repeat_read", "no_progress",
])
export const assistantToolEventSchema = z.strictObject({
    ...toolResultDetailSchema.shape,
    tool: z.enum(Object.keys(assistantToolLabels) as (keyof typeof assistantToolLabels)[]),
    code: z.enum(["ok", "scope_restricted", "invalid_input", "output_limit", "budget_exhausted", "unavailable", "invalid_draft"]),
    elapsedMs: duration,
})
export const assistantDiagnosticsSchema = z.strictObject({
    requestId: uuidSchema, traceId: uuidSchema,
    state: z.enum(["running", "succeeded", "answer", "partial", "question", "blocked", "failed", "cancelled"]),
    reason: blockedReasonSchema.optional(),
    adjustingFilters: z.literal(true).optional(),
    elapsedMs: duration,
    stages: z.array(z.strictObject({ stage: assistantErrorSchema.shape.stage, elapsedMs: duration })).min(1).max(64),
    toolsOmitted: duration.optional(),
    tools: z.array(assistantToolEventSchema).max(16),
})
export type AssistantDiagnostics = z.infer<typeof assistantDiagnosticsSchema>
