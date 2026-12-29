import { z } from "zod"
import { aiProviderSchema } from "./ai-settings.js"
import { assistantToolEventSchema, blockedReasonSchema } from "./assistant-diagnostics.js"
import { toolIssueSchema } from "./assistant-activity.js"
export { blockedReasonSchema }
import { assistantErrorSchema } from "./assistant-error.js"
import { uuidSchema } from "./identifiers.js"
import { protocolFields } from "./protocol-fields.js"
import { taskEvidenceKindSchema } from "./task-progress.js"
import { workspaceProposalSchema } from "./workspace.js"

const count = z.int().nonnegative()
// Details partition the provider totals. Missing fields are unknown, never estimates.
export const tokenUsageSchema = z.strictObject({
    inputTokens: count.optional(), outputTokens: count.optional(),
    cacheReadTokens: count.optional(), cacheWriteTokens: count.optional(), noCacheTokens: count.optional(),
    reasoningTokens: count.optional(),
})
export type TokenUsage = z.infer<typeof tokenUsageSchema>
export const requestSizesSchema = z.strictObject({
    toolBytes: count.optional(), systemBytes: count.optional(), contextBytes: count.optional(),
})
export type RequestSizes = z.infer<typeof requestSizesSchema>
const fingerprint = z.string().regex(/^[0-9a-f]{16}$/)
const tool = assistantToolEventSchema.shape.tool
// Persist only document properties and the structural slots of an edit.
// An identically named dynamic key must stay hidden, even below an operation.
const draft = protocolFields([workspaceProposalSchema])
const editRoots = z.enum(["operations", "editPlan", "placement", "mode", "independent", "presentation", "target"])
const operationSlots = z.enum(["changes", "component", "componentId", "query", "beforeId"])
export function draftTracePath(path: readonly PropertyKey[]) {
    const result = draft.pathOf(path)
    const root = editRoots.safeParse(path[0]).data
    if (!root) return result
    result[0] = root
    if (root === "editPlan" && path[1] === "unchanged") result[1] = "unchanged"
    if (root === "operations" && typeof result[1] === "number" && result[2] === "*") {
        result[2] = operationSlots.safeParse(path[2]).data ?? "*"
    }
    return result
}
const draftPropertySchema = z.enum(["*", ...draft.names, ...editRoots.options, ...operationSlots.options, "unchanged"])
const issuePath = z.array(draftPropertySchema.or(count)).max(16)
export type DraftPath = z.infer<typeof issuePath>
export const draftRuleSchema = z.enum([
    "invalid_type", "invalid_value", "invalid_union", "invalid_format", "too_small", "too_big", "unrecognized_keys", "custom",
])
export type DraftRule = z.infer<typeof draftRuleSchema>
export const traceComponentSchema = z.enum(workspaceProposalSchema.shape.components.element.options.map(c => c.shape.type.value))
export const traceProposalIssueSchema = z.strictObject({
    path: issuePath, rule: draftRuleSchema, component: traceComponentSchema.optional(),
    unknownCount: count.optional(), detailRead: z.boolean().optional(), inline: z.boolean().optional(),
})
export type TraceProposalIssue = z.infer<typeof traceProposalIssueSchema>
export const traceOutcomeSchema = z.enum(["draft", "question", "answer", "proposal", "partial", "blocked", "cancelled", "failed"])
export type BlockedReason = z.infer<typeof blockedReasonSchema>
export const traceDecisionSchema = z.enum([
    ...blockedReasonSchema.options,
    "model_question", "destination", "empty_search", "draft_only", "unchanged",
    "reuse", "repair", "correction", "split", "retry", "target", "other_question", "review",
])
export const modelToolSchema = tool.or(z.enum([
    "plan_workspace", "plan_transform", "name_fields", "write_transform", "repair_proposal", "replan", "review_delivery", "recall_results", "finish_turn",
]))
// Only a bounded prefix of registered names. Never store arguments or raw names.
export const rejectedBatchSchema = z.strictObject({
    mode: z.enum(["reads", "single"]), tools: z.array(modelToolSchema).max(12),
    count: count.min(2), firstInvalid: count, executed: z.literal(false),
})
export type RejectedBatch = z.infer<typeof rejectedBatchSchema>
export const bindingReasonSchema = z.enum([
    "query_input_alias", "query_input_unavailable", "control_query", "control_field", "control_type", "control_operator",
    "control_uuid", "control_enum",
])
export const dialogueStatusSchema = z.enum(["restored", "restarted", "session_changed", "context_changed", "snapshot_missing", "invalid"])
export type DialogueStatus = z.infer<typeof dialogueStatusSchema>
export const reviewIssueSchema = z.enum([
    "review_schema_invalid", "review_count_mismatch", "review_item_missing", "review_item_duplicate",
    "review_ref_unknown", "review_kind_mismatch", "review_target_mismatch", "review_field_mismatch",
    "review_role_mismatch", "review_scope_mismatch", "review_incomplete", "review_stale",
    "review_operator_mismatch", "review_intent_mismatch", "review_ambiguous",
])
export type ReviewIssue = z.infer<typeof reviewIssueSchema>
// Fixed protocol properties only. Never accept a model-supplied key or value.
export const traceTargetPropertySchema = z.enum([
    "taskId", "kind", "componentId", "intent", "field", "operator", "scope", "controlId", "queryId",
    "role", "chartType", "sourceId", "colors", "minEntries", "minDistinct", "expectedDisplay", "check",
])
export const workspaceBindingIssueSchema = z.enum([
    "workspace_invalid_params", "workspace_invalid_chart_binding", "workspace_invalid_query",
    "workspace_source_unavailable", "workspace_field_unavailable", "workspace_invalid_filter_operand",
    "workspace_invalid_count_filter", "workspace_invalid_control_binding", "workspace_invalid_rows_binding",
    "workspace_invalid_row_binding",
])
export const traceIssueSchema = z.enum([
    ...toolIssueSchema.options,
    ...reviewIssueSchema.options,
    ...draftRuleSchema.options, "invalid_key", "invalid_step", "invalid_input", "invalid_response", "invalid_reference",
    "invalid_document", "invalid_binding", "invalid_filter", "unconfirmed_query_value", "unavailable_tool",
    "scope_restricted", "unavailable_dependency", "sql_contract", "sql_invalid", ...workspaceBindingIssueSchema.options,
    "source", "dataset", "unknown_query", "destination", "sql_destination",
    "question", "missing_edit", "missing_proposal", "edit_constraint", "unchanged", "invalid_draft",
    ...bindingReasonSchema.options, "missing_row_identity", "output_count", "unknown_target", "view_conflict", "duplicate_change",
    "invalid_display_rule", "display_slots", "label_refs", "invalid_transform", "metadata_only",
])
export const traceEventSchema = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("dialogue"), status: dialogueStatusSchema }),
    z.strictObject({ kind: z.literal("stage"), stage: assistantErrorSchema.shape.stage }),
    z.strictObject({ kind: z.literal("timing"), phase: z.enum(["sources", "recheck", "preflight"]), elapsedMs: count, ok: z.boolean() }),
    z.strictObject({
        kind: z.literal("context"), sources: count, tables: count, components: count, recent: count,
        goal: z.boolean(), clarification: z.boolean(), selected: z.boolean(), previous: z.boolean(),
        toolsVersion: fingerprint,
        resumed: z.boolean().optional(), completed:count.optional(), rules:count.optional(),
    }),
    z.strictObject({
        kind: z.literal("model"), purpose: z.enum(["plan", "labels", "step", "script"]),
        action: z.enum(["call", "metadata", "question", "finish", "invalid", "error", "script"]),
        tool: modelToolSchema.optional(), elapsedMs: count, bytes: count, observations: count,
        projection: z.strictObject({ sourceBytes: count, bytes: count, deferred: count, tight: z.boolean() }).optional(),
        taskBytes:count.optional(),ruleBytes:count.optional(),workspaceBytes:count.optional(),cumulativeBytes:count.optional(),
        stageIndex:count.optional(), completed:count.optional(),
        correction: z.enum(["local", "resubmit", "other"]).optional(),
        review: z.strictObject({ phase: z.enum(["initial", "local"]), revision: count, items: count }).optional(),
        ...tokenUsageSchema.shape, ...requestSizesSchema.shape,
    }),
    assistantToolEventSchema.extend({
        kind: z.literal("tool"), system: z.literal(true).optional(), search: z.boolean().optional(), matches: count.optional(), suggestions: count.optional(),
        columns: count.optional(), relations: count.optional(), more: z.boolean().optional(),
        dataset: count.optional(),
        valueCount: count.optional(),
        proposalVersion: fingerprint.optional(), parameterIssues: z.array(traceProposalIssueSchema).max(6).optional(),
    }),
    z.strictObject({ kind: z.literal("decision"), reason: traceDecisionSchema, cached: z.boolean().optional(),
        goal: z.enum(["create", "edit", "query", "mutation", "answer", "dictionary"]).optional(), requirements: count.optional(),
        tool: modelToolSchema.optional(), ref: z.string().regex(/^r\d{1,10}$/).optional(), batchSize: count.optional(),
        batch: rejectedBatchSchema.optional(),
        detail: z.enum(["same_request", "same_result", "empty_page", "validated", "same_failure"]).optional(),
        stage: z.enum(["contract", "analysis", "prepare", "binding"]).optional(), issue: z.string().refine(value => traceIssueSchema.safeParse(value).success).optional(),
        itemIndex: count.optional(), expectedKind: taskEvidenceKindSchema.optional(), actualKind: taskEvidenceKindSchema.optional(),
        targetIndex: count.optional(), targetProperty: traceTargetPropertySchema.optional(),
        completed: count.optional(), pending: count.optional(),
    }),
    z.strictObject({
        kind: z.literal("rejection"), issues: count, path: issuePath.optional(), rule: draftRuleSchema.optional(),
        binding: bindingReasonSchema.optional(), filterableCount: count.optional(), queryResolved: z.boolean().optional(),
        code: z.enum(["invalid_document", "invalid_filter", "invalid_binding", "unconfirmed_query_value"]),
    }),
])
export type TraceEvent = z.infer<typeof traceEventSchema>
export const traceSummarySchema = z.strictObject({
    requestId: uuidSchema, traceId: uuidSchema, conversationId: uuidSchema,
    surface: z.enum(["create", "edit"]), workspaceId: uuidSchema.optional(), startedAt: count, elapsedMs: count,
    provider: aiProviderSchema, model: fingerprint, outcome: traceOutcomeSchema,
    delivery: z.enum(["draft", "proposal", "answer"]).optional(), followUp: z.literal(true).optional(),
    notices: count.optional(),
    stage: assistantErrorSchema.shape.stage, calls: count, tools: count, bytes: count,
    ...tokenUsageSchema.shape,
    repair: z.enum(["none", "attempted", "accepted"]),
    failure: z.enum(["configuration", "authentication", "authorization", "invalid", "unavailable", "conflict",
        "timeout", "budget", "provider", "response", "reference", "validation", "no_progress", "internal"]).optional(),
})
export const MAX_TRACE_EVENTS = 96
const reviewPhaseUsage = z.strictObject({
    calls: count, items: count, elapsedMs: count, inputTokens: count.optional(), outputTokens: count.optional(),
})
export const assistantTraceSchema = traceSummarySchema.extend({
    instance: fingerprint.optional(),
    correctionUsage: z.strictObject({
        local: count, resubmit: count, calls: count, inputTokens: count.optional(), outputTokens: count.optional(),
    }).optional(),
    reviewUsage: z.strictObject({ initial: reviewPhaseUsage, local: reviewPhaseUsage }).optional(),
    release: z.string().max(64).regex(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/), promptVersion: fingerprint,
    events: z.array(z.strictObject({ at: count, event: traceEventSchema })).max(MAX_TRACE_EVENTS),
    incomplete: z.boolean(),
})
export type TraceSummary = z.infer<typeof traceSummarySchema>
export type AssistantTrace = z.infer<typeof assistantTraceSchema>
