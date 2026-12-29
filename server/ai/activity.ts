import { traceEventSchema } from "../../shared/schemas/assistant-trace.js"
import { inspectionStatusSchema, isSubmissionTool, toolIssueSchema, type AssistantActivity, type ToolResultDetail } from "../../shared/schemas/assistant-activity.js"
import { assistantToolEventSchema } from "../../shared/schemas/assistant-diagnostics.js"
import { dictionaryLimits } from "../../shared/dictionary-limits.js"
import type { WorkspaceToolResult } from "./tools/types.js"
import type { TraceWriter } from "./turn-trace.js"

export const publicToolEvent = assistantToolEventSchema.strip()

// Project once, before the live and recorded streams diverge. Never forward
// input paths, field references, raw values, driver messages or free text.
export function toolResultDetail(tool: string, result?: WorkspaceToolResult<unknown>): ToolResultDetail {
    if (!result) return {}
    if (!result.ok) {
        const issue = toolIssueSchema.safeParse(result.validation?.[0]?.code).data
        return issue ? { issue } : {}
    }
    const { data } = result
    if (tool !== "inspect_field" || !data || typeof data !== "object" || !("status" in data)) return {}
    const inspection = inspectionStatusSchema.safeParse(data.status).data
    if (!inspection) return {}
    const extended = "valueLimit" in data && data.valueLimit === dictionaryLimits.extended
    return { inspection, ...(inspection === "too_many_values" && { valueLimit: extended ? dictionaryLimits.extended : dictionaryLimits.distinct }),
        ...("reusedDictionary" in data && data.reusedDictionary === true && { reusedDictionary: true as const }),
        ...("issue" in data && data.issue === "dictionary_unavailable" && { issue: data.issue }) }
}

type Submission = {
    tool: string; submitted: number; executed: number; failed: number; passed: number; cached: number; cachedFailures: number
}

// Count before truncating the public timeline. Only registered tool names and
// counters survive. In particular, a rejected envelope is not a tool invocation.
export class DeliveryReceipts {
    readonly #submissions = new Map<string, Submission>()
    draftGenerated = false

    get submissions() { return [...this.#submissions.values()] }

    #entry(tool: string) {
        const counts = this.#submissions.get(tool) ??
            { tool, submitted: 0, executed: 0, failed: 0, passed: 0, cached: 0, cachedFailures: 0 }
        this.#submissions.set(tool, counts)
        return counts
    }

    submit(tool: string) {
        if (isSubmissionTool(tool)) this.#entry(tool).submitted++
    }

    observe({ kind, tool, code }: AssistantActivity) {
        if (kind === "model" || !isSubmissionTool(tool)) return
        const counts = this.#entry(tool)
        if (kind === "reuse") {
            counts.cached++
            if (code === "same_failure") counts.cachedFailures++
            return
        }
        counts.executed++
        if (code === "ok") counts.passed++
        else counts.failed++
    }
}

// Project only controlled names, status codes and timings. A requested call
// and a completed invocation are different events, even with the same name.
export function turnActivity(record?: TraceWriter) {
    const items: AssistantActivity[] = []
    const receipts = new DeliveryReceipts()
    const push = (entry: AssistantActivity) => {
        receipts.observe(entry)
        if (items.length === 96) items.splice(48, 2, { kind: "system", tool: "omitted", code: "omitted" })
        items.push(entry)
    }
    const write: TraceWriter = value => {
        record?.(value)
        const event = traceEventSchema.safeParse(value).data
        if (event?.kind === "tool") push({ kind: event.system ? "system" : "tool", ...publicToolEvent.parse(event) })
        if (event?.kind === "model") push({ kind: "model", tool: event.tool ?? event.purpose, code: event.action, elapsedMs: event.elapsedMs })
        if (event?.kind === "decision") {
            const { tool, detail, reason } = event
            if (event.cached && tool && detail) {
                push({ kind: "reuse", tool, code: detail })
            } else if (["repair", "retry", "correction", "split"].includes(reason)) {
                push({ kind: "system", tool: reason, code: reason })
            }
        }
    }
    const describe = (ok: boolean) => push({ kind: "system", tool: "describe_dataset", code: ok ? "ok" : "unavailable" })
    return { items, write, describe, receipts }
}
