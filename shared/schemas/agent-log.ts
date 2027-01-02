import { z } from "zod"
import { traceEventSchema, traceSummarySchema } from "./assistant-trace.js"
import { uuidSchema } from "./identifiers.js"

const count = z.int().nonnegative()
const timestamp = z.coerce.number().int().nonnegative()

export const agentLogFilterSchema = traceSummarySchema.pick({
    conversationId: true, workspaceId: true, provider: true, model: true, outcome: true,
}).partial().extend({
    id: uuidSchema.optional(),
    scope: z.enum(["all", "unassigned"]).optional(),
    from: timestamp.optional(),
    until: timestamp.optional(),
    before: uuidSchema.optional(),
}).refine(q => (q.from === undefined || q.until === undefined || q.from < q.until) && !(q.workspaceId && q.scope === "unassigned"))

export const agentLogCursorSchema = z.strictObject({ after: timestamp.optional() })
export const agentLogSummarySchema = traceSummarySchema.extend({
    state: z.enum(["running", "finished", "interrupted"]),
    incomplete: z.boolean(),
    detailed: z.boolean(),
})

// Only the server's protected projection enters this contract. No write endpoint accepts a diagnostic payload.
export const agentLogStepSchema = z.strictObject({
    kind: z.literal("detail"),
    category: z.enum(["context", "submission", "tool_result", "diagnostic", "changes", "outcome"]),
    modelCall: z.int().positive().optional(),
    data: z.record(z.string(), z.json()),
})
// Previous encrypted audit details are read-only. The live journal cannot emit them.
const archiveSchema = agentLogStepSchema.extend({ category: z.literal("archive") })
export const agentLogEntrySchema = z.strictObject({
    seq: z.int().positive(), at: count, event: z.union([traceEventSchema, agentLogStepSchema, archiveSchema]),
})
export const agentLogPageSchema = z.strictObject({
    items: z.array(agentLogSummarySchema), next: uuidSchema.nullable(), days: z.int().positive(), writeFailed: z.boolean(),
})
export const agentLogDetailSchema = z.strictObject({
    summary: agentLogSummarySchema, entries: z.array(agentLogEntrySchema), next: z.int().positive().nullable(),
})

export type AgentLogFilter = z.infer<typeof agentLogFilterSchema>
export type AgentLogCursor = z.infer<typeof agentLogCursorSchema>
export type AgentLogSummary = z.infer<typeof agentLogSummarySchema>
export type AgentLogStep = z.infer<typeof agentLogStepSchema>
export type AgentLogEntry = z.infer<typeof agentLogEntrySchema>
export type AgentLogPage = z.infer<typeof agentLogPageSchema>
export type AgentLogDetail = z.infer<typeof agentLogDetailSchema>
