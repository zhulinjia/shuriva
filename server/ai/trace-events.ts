import { asSchema, type ToolSet } from "ai"
import { assistantToolEventSchema } from "../../shared/schemas/assistant-diagnostics.js"
import type { TraceEvent, TraceSummary } from "../../shared/schemas/assistant-trace.js"
import { ServiceError } from "../errors.js"
import type { UsageObserver } from "./model-transport.js"
import type { WorkspaceToolEvent, WorkspaceToolResult } from "./tools/types.js"
import { finishTurn } from "./tools/finish-turn.js"
import { versionOf, type TraceWriter } from "./turn-trace.js"

type ModelEvent = Extract<TraceEvent, { kind: "model" }>

export function toolVersion(tools: ToolSet) {
    try {
        return versionOf(JSON.stringify(Object.entries({ ...tools, finish_turn: finishTurn }).map(([name, tool]) =>
            [name, tool.description, asSchema(tool.inputSchema).jsonSchema])))
    } catch {
        return versionOf(JSON.stringify(Object.keys(tools)))
    }
}

function knownTool(name: string) {
    return assistantToolEventSchema.shape.tool.safeParse(name).data ?? "unknown_tool"
}

export function modelSpan(record: TraceWriter | undefined, purpose: ModelEvent["purpose"], prompt: object) {
    const start = performance.now()
    const observations = "results" in prompt && Array.isArray(prompt.results) ? prompt.results.length : 0
    let bytes = 0
    let tokens: Parameters<UsageObserver>[0] = {}
    return {
        onTokens({ inputTokens, outputTokens }: Parameters<UsageObserver>[0]) { tokens = { inputTokens, outputTokens } },
        sent(size: number) { bytes = size },
        end(action: ModelEvent["action"], name?: string) {
            const tool = name === "plan_workspace" || name === "name_fields" || name === "plan_transform" || name === "write_transform" || name === "repair_workspace"
                ? name : name && knownTool(name)
            record?.({ kind: "model", purpose, action, tool: tool || undefined, ...tokens,
                elapsedMs: Math.round(performance.now() - start), bytes, observations })
        },
    }
}

export function toolRecorder(record: TraceWriter) {
    const datasets = new Map<string, number>()
    return (event: WorkspaceToolEvent, input: unknown, result?: WorkspaceToolResult<unknown>) => {
        const tool = knownTool(event.tool)
        const item: Extract<TraceEvent, { kind: "tool" }> = { kind: "tool", tool, code: event.code, elapsedMs: event.elapsedMs }
        const args = input && typeof input === "object" ? input : {}
        if (result?.ok && result.data && typeof result.data === "object") {
            const data = result.data
            if (tool === "list_datasets" && "datasets" in data && Array.isArray(data.datasets)) {
                item.search = "search" in args && !!args.search
                item.matches = data.datasets.length
                item.suggestions = "availableTables" in data && Array.isArray(data.availableTables) ? data.availableTables.length : 0
            }
            if (tool === "describe_dataset" && "columns" in data && Array.isArray(data.columns)) {
                item.columns = data.columns.length
                if ("businessRuleCount" in data && typeof data.businessRuleCount === "number") item.rules = data.businessRuleCount
                item.relations = "relations" in data && Array.isArray(data.relations) ? data.relations.length : 0
            }
            if (tool === "get_business_rules" && "rules" in data && Array.isArray(data.rules)) item.rules = data.rules.length
            if ("nextCursor" in data) item.more = data.nextCursor != null || ("nextRelationCursor" in data && data.nextRelationCursor != null)
            if ("sourceId" in args && "tableName" in args) {
                const key = versionOf(JSON.stringify([args.sourceId, args.tableName]))
                if (!datasets.has(key)) datasets.set(key, datasets.size + 1)
                item.dataset = datasets.get(key)
            }
        }
        record(item)
    }
}

const validationFailures = new Set([
    "ai_invalid_workspace", "ai_invalid_query_plan", "ai_invalid_table_columns", "ai_query_fields_unavailable",
    "ai_query_control_unsupported", "ai_query_filter_invalid", "ai_query_order_invalid", "ai_unconfirmed_filter_value",
])

export function traceFailure(error: unknown): TraceSummary["failure"] {
    if (!(error instanceof ServiceError)) return "internal"
    if (error.reason && validationFailures.has(error.reason)) return "validation"
    switch (error.reason) {
        case "ai_timeout": return "timeout"
        case "ai_daily_budget_exhausted": case "ai_context_too_large": case "ai_tool_budget_exhausted": return "budget"
        case "ai_invalid_response": case "ai_invalid_tool_call": case "ai_response_too_large": return "response"
        case "ai_invalid_reference": return "reference"
        case "ai_no_progress": return "no_progress"
        case "ai_source_scope_changed": return "conflict"
        case "ai_not_configured": case "ai_model_not_enabled": case "ai_provider_not_configured": return "configuration"
        case "ai_authentication_failed": return "authentication"
        case "ai_access_denied": return "authorization"
    }
    return ({
        unauthorized: "authentication", forbidden: "authorization", upstream_failure: "provider", invalid_input: "invalid",
        conflict: "conflict", unavailable: "unavailable", not_found: "unavailable", rate_limited: "budget",
    } as const)[error.code]
}
