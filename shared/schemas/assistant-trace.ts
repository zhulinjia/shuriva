import { z } from "zod"
import { aiProviderSchema } from "./ai-settings.js"
import { assistantToolEventSchema } from "./assistant-diagnostics.js"
import { assistantErrorSchema } from "./assistant-error.js"
import { uuidSchema } from "./identifiers.js"

const count = z.int().nonnegative()
const fingerprint = z.string().regex(/^[0-9a-f]{16}$/)
const tool = assistantToolEventSchema.shape.tool
// Only public contract keys and array positions may be retained in diagnostics.
export const draftPropertySchema = z.enum([
    "*", "startDay", "endDay", "toDate", "throughToday", "count", "mode", "changes", "component", "query", "pageFilters", "panel", "kpi", "threshold", "baseline", "recordView", "periods", "ranges", "valueFormat", "xFormat",
    "editPlan", "fieldLabels", "layout", "width", "order", "pin", "hidden", "wrap", "align", "group", "hint",
    "precision", "currency", "scale", "timeZone", "dictionary", "rules", "color", "when", "scope", "join", "compareField", "values", "bold", "icon",
    "version", "title", "description", "queries", "components", "id", "datasourceId", "table", "fields", "metricId",
    "filters", "field", "operator", "value", "orderBy", "direction", "limit", "offset", "type", "queryId",
    "columns", "format", "controls", "label", "valueType", "rowsFrom", "operation", "rowFrom", "componentId", "keyField",
    "display", "props", "defaultValue", "lookup", "relationId", "as", "operations", "actions", "apiActions", "trigger", "event",
    "groupBy", "having", "timeBucket", "unit", "aggregates", "fn", "distinct", "chartType", "xField", "yField",
    "time", "period", "range", "from", "to", "fill", "series", "splitBy", "axis", "mark",
    "appearance", "legend", "grid", "labels", "smooth", "height", "palette", "xTitle", "yTitle",
    "analysis", "comparison", "cumulative", "movingAverage", "summary", "top", "share", "target", "warning", "anomaly",
])
const issuePath = z.array(draftPropertySchema.or(count)).max(16)
export type DraftPath = z.infer<typeof issuePath>
export const draftRuleSchema = z.enum([
    "invalid_type", "invalid_value", "invalid_union", "invalid_format", "too_small", "too_big", "unrecognized_keys", "custom",
])
export type DraftRule = z.infer<typeof draftRuleSchema>
export const traceOutcomeSchema = z.enum(["draft", "question", "answer", "proposal", "blocked", "cancelled", "failed"])
// Only the server may classify an interruption. No rejected payload enters the public reason.
export const blockedReasonSchema = z.enum([
    "validation", "invalid_step", "invalid_reference", "missing_step", "missing_edit",
    "turn_limit", "repeat_read", "no_progress", "duplicate_question",
])
export type BlockedReason = z.infer<typeof blockedReasonSchema>
export const traceDecisionSchema = z.enum([
    ...blockedReasonSchema.options,
    "model_question", "destination", "empty_search", "draft_only",
    "reuse", "repair", "correction", "retry", "target", "other_question",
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
        tool: tool.or(z.enum(["plan_workspace", "plan_transform", "name_fields", "write_transform", "repair_workspace", "replan"])).optional(), elapsedMs: count, bytes: count, observations: count,
        inputTokens: count.optional(), outputTokens: count.optional(),
    }),
    assistantToolEventSchema.extend({
        kind: z.literal("tool"), search: z.boolean().optional(), matches: count.optional(), suggestions: count.optional(),
        columns: count.optional(), relations: count.optional(), rules: count.optional(), more: z.boolean().optional(),
        dataset: count.optional(),
    }),
    z.strictObject({ kind: z.literal("decision"), reason: traceDecisionSchema }),
    z.strictObject({
        kind: z.literal("rejection"), issues: count, path: issuePath.optional(), rule: draftRuleSchema.optional(),
        code: z.enum(["invalid_document", "invalid_filter", "invalid_binding", "unconfirmed_query_value"]),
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
