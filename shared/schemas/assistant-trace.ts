import { z } from "zod"
import { aiProviderSchema } from "./ai-settings.js"
import { assistantToolEventSchema } from "./assistant-diagnostics.js"
import { assistantErrorSchema } from "./assistant-error.js"
import { uuidSchema } from "./identifiers.js"

const count = z.int().nonnegative()
const fingerprint = z.string().regex(/^[0-9a-f]{16}$/)
const tool = assistantToolEventSchema.shape.tool
export const traceOutcomeSchema = z.enum(["draft", "question", "answer", "proposal", "cancelled", "failed"])
export const traceDecisionSchema = z.enum([
    "model_question", "missing_step", "missing_edit", "destination", "empty_search", "repeat_read",
    "reuse", "repair", "correction", "retry", "validation", "target", "other_question",
])
export const traceEventSchema = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("stage"), stage: assistantErrorSchema.shape.stage }),
    z.strictObject({
        kind: z.literal("context"), sources: count, tables: count, components: count, recent: count,
        goal: z.boolean(), clarification: z.boolean(), selected: z.boolean(), previous: z.boolean(),
        toolsVersion: fingerprint,
    }),
    z.strictObject({
        kind: z.literal("model"), purpose: z.enum(["plan", "labels", "step", "script"]),
        action: z.enum(["call", "metadata", "question", "finish", "invalid", "error", "script"]),
        tool: tool.or(z.enum(["plan_workspace", "plan_transform", "name_fields", "write_transform"])).optional(), elapsedMs: count, bytes: count, observations: count,
        inputTokens: count.optional(), outputTokens: count.optional(),
    }),
    assistantToolEventSchema.extend({
        kind: z.literal("tool"), search: z.boolean().optional(), matches: count.optional(), suggestions: count.optional(),
        columns: count.optional(), relations: count.optional(), rules: count.optional(), more: z.boolean().optional(),
        dataset: count.optional(),
    }),
    z.strictObject({ kind: z.literal("decision"), reason: traceDecisionSchema }),
    z.strictObject({
        kind: z.literal("rejection"), issues: count,
        code: z.enum(["invalid_document", "invalid_filter", "invalid_binding", "unconfirmed_filter_value", "unconfirmed_query_value"]),
    }),
])
export type TraceEvent = z.infer<typeof traceEventSchema>
export const traceSummarySchema = z.strictObject({
    requestId: uuidSchema, traceId: uuidSchema, conversationId: uuidSchema,
    surface: z.enum(["create", "edit"]), workspaceId: uuidSchema.optional(), startedAt: count, elapsedMs: count,
    provider: aiProviderSchema, model: fingerprint, outcome: traceOutcomeSchema,
    stage: assistantErrorSchema.shape.stage, calls: count, tools: count, bytes: count,
    inputTokens: count.optional(), outputTokens: count.optional(),
    repair: z.enum(["none", "attempted", "accepted"]),
    failure: z.enum(["configuration", "authentication", "authorization", "invalid", "unavailable", "conflict",
        "timeout", "budget", "provider", "response", "reference", "validation", "no_progress", "internal"]).optional(),
})
export const MAX_TRACE_EVENTS = 96
export const assistantTraceSchema = traceSummarySchema.extend({
    release: z.string().max(64).regex(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/), promptVersion: fingerprint,
    events: z.array(z.strictObject({ at: count, event: traceEventSchema })).max(MAX_TRACE_EVENTS),
    incomplete: z.boolean(),
})
export type TraceSummary = z.infer<typeof traceSummarySchema>
export type AssistantTrace = z.infer<typeof assistantTraceSchema>
