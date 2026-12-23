import { z } from "zod"
import { assistantErrorSchema } from "./assistant-error.js"
import { uuidSchema } from "./identifiers.js"

export const assistantDiagnosticQuerySchema = z.strictObject({ traceId: uuidSchema.optional() })
const duration = z.int().nonnegative()
export const assistantToolEventSchema = z.strictObject({
    tool: z.enum(["list_datasets", "describe_dataset", "list_workspace_capabilities", "list_api_actions",
        "get_business_rules", "propose_business_rule", "describe_workspace", "propose_workspace", "query_dataset",
        "propose_sql", "validate_query", "unknown_tool"]),
    code: z.enum(["ok", "scope_restricted", "invalid_input", "output_limit", "budget_exhausted", "unavailable", "invalid_draft"]),
    elapsedMs: duration,
})
export const assistantDiagnosticsSchema = z.strictObject({
    requestId: uuidSchema, traceId: uuidSchema,
    state: z.enum(["running", "succeeded", "question", "blocked", "failed", "cancelled"]),
    elapsedMs: duration,
    stages: z.array(z.strictObject({ stage: assistantErrorSchema.shape.stage, elapsedMs: duration })).min(1).max(64),
    tools: z.array(assistantToolEventSchema).max(16),
})
export type AssistantDiagnostics = z.infer<typeof assistantDiagnosticsSchema>
