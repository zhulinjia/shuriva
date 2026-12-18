import { z } from "zod"
import { aiProviderSchema } from "./ai-settings.js"
import { assistantTraceSchema, traceOutcomeSchema, traceSummarySchema } from "./assistant-trace.js"
import { uuidSchema } from "./identifiers.js"

export const LOG_PAGE_SIZE = 25
const reference = z.string().regex(/^[a-f0-9]{24}$/)
export const logKindSchema = z.enum(["ai", "query", "operation", "runtime"])
const runtimeCode = z.enum(["render_failure", "auto_refresh_failure", "script_failure", "script_trial_failure"])
export const runtimeReportSchema = z.strictObject({ revision: z.int().positive(), code: runtimeCode,
    componentId: z.string().min(1).max(255).optional(), parentRequestId: uuidSchema.optional() })
export const runtimeRecordedSchema = z.strictObject({ ok: z.literal(true) })
export type RuntimeCode = z.infer<typeof runtimeCode>

const eventOutcome = z.enum(["succeeded", "pending", "cancelled", "failed", "unknown", "accepted", "rejected", "expired",
    "reviewed_present", "reviewed_absent"])
export const queryCode = z.enum(["rows", "total", "preview", "version", "api_read", "api_records"])
const operationCode = z.enum([
    "save", "create", "duplicate", "remove", "restore", "undo", "redo", "manage", "export",
    "authorize", "db_prepare", "db_execute", "db_cancel", "db_review", "db_reconcile",
    "api_prepare", "api_confirm", "api_cancel", "api_resolve",
    "note_prepare", "note_execute", "note_cancel", "refund_prepare", "refund_execute", "export_prepare", "export_execute",
])
const event = z.strictObject({
    requestId: uuidSchema, startedAt: z.int().nonnegative(), elapsedMs: z.int().nonnegative(),
    workspaceId: uuidSchema.optional(), outcome: eventOutcome,
    componentRef: reference.optional(),
    reason: z.enum(["invalid_input", "unauthorized", "forbidden", "not_found", "conflict", "rate_limited", "unavailable",
        "upstream_failure", "internal"]).optional(),
})
const query = event.extend({ kind: z.literal("query"), code: queryCode, rowCount: z.int().nonnegative().optional() })
const operation = event.extend({ kind: z.literal("operation"), code: operationCode })
const runtime = event.extend({ kind: z.literal("runtime"), workspaceId: uuidSchema, code: runtimeCode, outcome: z.literal("failed"),
    parentRequestId: uuidSchema.optional() })
export const logEventSchema = z.discriminatedUnion("kind", [query, operation, runtime])
export type LogEvent = z.infer<typeof logEventSchema>
export type LogCode = LogEvent["code"]
export const logEntrySchema = z.discriminatedUnion("kind", [assistantTraceSchema.extend({ kind: z.literal("ai") }), query, operation, runtime])
export type LogEntry = z.infer<typeof logEntrySchema>

const timestamp = z.coerce.number().int().nonnegative()
export const logFilterSchema = z.strictObject({
    kind: logKindSchema.optional(),
    id: uuidSchema.optional(), conversationId: uuidSchema.optional(),
    provider: aiProviderSchema.optional(), model: traceSummarySchema.shape.model.optional(),
    outcome: traceOutcomeSchema.or(eventOutcome).optional(), from: timestamp.optional(), until: timestamp.optional(),
    before: uuidSchema.optional(),
}).refine(q => q.from === undefined || q.until === undefined || q.from < q.until)
export type LogFilter = z.infer<typeof logFilterSchema>
export const logPageSchema = z.strictObject({
    components: z.record(reference, z.string()),
    items: z.array(logEntrySchema).max(LOG_PAGE_SIZE), next: uuidSchema.nullable(),
    models: z.array(traceSummarySchema.pick({ provider: true, model: true })).max(2000),
    days: z.int().positive(), capacity: z.int().positive(), eventCapacity: z.int().positive(), writeFailed: z.boolean(),
})
export type LogPage = z.infer<typeof logPageSchema>
