import { asSchema, type ToolSet } from "ai"
import { assistantToolEventSchema } from "../../shared/schemas/assistant-diagnostics.js"
import {
    modelToolSchema, requestSizesSchema, tokenUsageSchema, type RequestSizes, type TokenUsage, type TraceEvent, type TraceSummary,
} from "../../shared/schemas/assistant-trace.js"
import { ServiceError } from "../errors.js"
import type { WorkspaceToolEvent, WorkspaceToolResult } from "./tools/types.js"
import { finishTurn } from "./tools/finish-turn.js"
import { contracts } from "./schemas/capability-contracts.js"
import { proposalTrace } from "./trace-proposal.js"
import { versionOf, type TraceWriter } from "./turn-trace.js"
import { publicToolEvent } from "./activity.js"
import { dictionaryLimits } from "../../shared/dictionary-limits.js"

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

export async function timedRead<T>(record: TraceWriter | undefined, phase: Extract<TraceEvent, { kind: "timing" }>["phase"], read: () => Promise<T>) {
    if (!record) return read()
    const start = performance.now()
    let ok = false
    try {
        const value = await read()
        ok = true
        return value
    } finally {
        try {
            record({ kind: "timing", phase, elapsedMs: Math.round(performance.now() - start), ok })
        } catch {
            // A diagnostic sink cannot replace the original result or error.
        }
    }
}

export function modelSpan(record: TraceWriter | undefined, purpose: ModelEvent["purpose"], prompt: object) {
    const start = performance.now()
    const validation = "revision" in prompt && typeof prompt.revision === "number" &&
        "validation" in prompt && Array.isArray(prompt.validation) ? prompt.validation : []
    const observations = "results" in prompt && Array.isArray(prompt.results) ? prompt.results.length : 0
    let detail: Partial<ModelEvent> = {}
    let bytes = 0
    let tokens: TokenUsage | undefined
    let sizes: RequestSizes | undefined
    let projection: ModelEvent["projection"]
    return {
        context(context: object, stageIndex?: number, repairOffered = false) {
            if (!record) return
            const entries = Object.entries(context)
            const bytesOf = (keys: string[]) => {
                const fields = entries.filter(([key, value]) => value !== undefined && keys.includes(key))
                if (fields.length) return Buffer.byteLength(JSON.stringify(Object.fromEntries(fields)))
            }
            const view: Record<string, unknown> = { ...context }
            const count = (key: string) => Array.isArray(view[key]) ? view[key].length : 0
            const revision = view.revision
            detail = {
                stageIndex,
                ...(typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0 &&
                    Array.isArray(view.validation) && { repairView: {
                        revision, editable: count("editable"), offered: repairOffered, suggestion: !!view.suggestedRepair,
                        choices: count("objects") + count("layoutEdits") + count("bindingOptions") + count("componentRenames"),
                    } }),
                recoveryBytes: bytesOf(["validation", "correctionMemory", "proposalDiff", "proposalInspection", "workspaceCheck",
                    "suggestedRepair", "submitted", "bindingOptions", "componentConflicts", "componentRenames",
                    "repairImpact", "layoutEdits", "editable", "objects", "correction", "diagnosticChanges"]),
                evidenceBytes: bytesOf(["results", "directory", "knownDatasets"]),
                memoryBytes: bytesOf(["dialogue", "workingMemory", "taskConstraints"]),
                taskBytes: bytesOf(["task", "taskProgress", "taskProgressPage", "workspaceTask"]),
                ruleBytes: bytesOf(["workspaceRules"]),
                workspaceBytes: bytesOf(["queries", "components", "fields", "workspace", "componentScope", "focus", "capabilities"]),
            }
        },
        projected({ sourceBytes, bytes, deferred, tight }: NonNullable<ModelEvent["projection"]>) {
            if (deferred || tight) projection = { sourceBytes, bytes, deferred, tight }
        },
        onTokens(usage: TokenUsage) { tokens ??= tokenUsageSchema.safeParse(usage).data },
        sent(size: number, parts?: RequestSizes, profile?: NonNullable<RequestSizes["wire"]>["profile"]) {
            bytes = size
            sizes = requestSizesSchema.safeParse(parts).data
            if (profile && sizes?.wire) sizes.wire.profile = profile
        },
        end(action: ModelEvent["action"], name?: string) {
            const tool = name ? modelToolSchema.safeParse(name).data ?? "unknown_tool" : undefined
            record?.({ kind: "model", purpose, action, tool, ...tokens, ...sizes, ...detail,
                ...(validation.length && { correction: tool === "repair_proposal" ? "local" :
                    tool && validation.some(issue => issue?.tool === tool) ? "resubmit" : "other" }),
                ...(projection && { projection }), elapsedMs: Math.round(performance.now() - start), bytes, observations })
        },
    }
}

export function toolRecorder(record: TraceWriter, current?: () => ToolSet[string] | undefined,
    componentType?: (id: string) => string | undefined) {
    const datasets = new Map<string, number>()
    const read = new Set<string>()
    return (event: WorkspaceToolEvent, input: unknown, result?: WorkspaceToolResult<unknown>, system = false) => {
        const tool = knownTool(event.tool)
        const item: Extract<TraceEvent, { kind: "tool" }> = { kind: "tool", ...(system && { system: true }),
            ...publicToolEvent.parse({ ...event, tool }) }
        const args = input && typeof input === "object" ? input : {}
        if (tool === "propose_workspace") Object.assign(item, proposalTrace(current?.(), args, read,
            result && !result.ok ? result.validation : undefined, componentType))
        if (result?.ok && result.data && typeof result.data === "object") {
            const data = result.data
            if (tool === "list_workspace_capabilities" && "contract" in data &&
                typeof data.contract === "string" && contracts.has(data.contract)) read.add(data.contract)
            if (tool === "inspect_field" && "status" in data) {
                if ("values" in data && Array.isArray(data.values) && data.values.length <= dictionaryLimits.extended) item.valueCount = data.values.length
                else if ("valueCount" in data && typeof data.valueCount === "number" && Number.isSafeInteger(data.valueCount) &&
                    data.valueCount >= 0 && data.valueCount <= dictionaryLimits.capacity) item.valueCount = data.valueCount
            }
            if (tool === "list_datasets" && "datasets" in data && Array.isArray(data.datasets)) {
                item.search = "search" in args && !!args.search
                item.matches = data.datasets.length
                item.suggestions = "availableTables" in data && Array.isArray(data.availableTables) ? data.availableTables.length : 0
            }
            if (tool === "describe_dataset" && "columns" in data && Array.isArray(data.columns)) {
                item.columns = data.columns.length
                item.relations = "relations" in data && Array.isArray(data.relations) ? data.relations.length : 0
            }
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
        case "ai_dialogue_unavailable": case "ai_source_scope_changed": return "conflict"
        case "ai_endpoint_redirect": case "ai_model_unavailable": case "ai_not_configured": case "ai_model_not_enabled": case "ai_provider_not_configured": return "configuration"
        case "ai_authentication_failed": return "authentication"
        case "ai_sources_restricted": case "ai_access_denied": return "authorization"
    }
    return ({
        unauthorized: "authentication", forbidden: "authorization", upstream_failure: "provider", invalid_input: "invalid",
        conflict: "conflict", unavailable: "unavailable", not_found: "unavailable", rate_limited: "budget",
    } as const)[error.code]
}
