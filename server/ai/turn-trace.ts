import { createHash } from "node:crypto"
import { MAX_TRACE_EVENTS, assistantTraceSchema, traceEventSchema, type AssistantTrace,
    type TraceEvent, type TraceSummary } from "../../shared/schemas/assistant-trace.js"
import type { AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { releaseVersion } from "../operations/readiness.js"
import { EDIT_PLAN_PROMPT, STATISTIC_LABELS_PROMPT, TRANSFORM_PLAN_PROMPT, TRANSFORM_SOURCE_PROMPT, WORKSPACE_SYSTEM_PROMPT } from "./prompt.js"

export function versionOf(value: string) {
    return createHash("sha256").update(value).digest("hex").slice(0, 16)
}
const promptVersion = versionOf(JSON.stringify([WORKSPACE_SYSTEM_PROMPT, EDIT_PLAN_PROMPT, STATISTIC_LABELS_PROMPT,
    TRANSFORM_PLAN_PROMPT, TRANSFORM_SOURCE_PROMPT]))

export type TraceSink = (report: AssistantTrace) => void
export type TraceWriter = (event: TraceEvent) => void

// One recorder per attempt. Never hold request objects, session identifiers, model text or raw tool payloads.
export class TurnTrace {
    private readonly start = performance.now()
    private readonly events: AssistantTrace["events"] = []
    private readonly identity: Pick<TraceSummary, "traceId" | "requestId" | "conversationId" | "surface" | "workspaceId" | "startedAt" | "provider" | "model">
    private stage: TraceSummary["stage"] = "input"
    // The event buffer is bounded independently of the lifetime totals.
    private calls = 0
    private tools = 0
    private bytes = 0
    private inputTokens: number | undefined = 0
    private outputTokens: number | undefined = 0
    private incomplete = false
    private closed = false

    constructor(input: Pick<AssistantTurn, "requestId" | "surface" | "aiModel" | "editor">, traceId: string, conversationId = traceId) {
        this.identity = { traceId, requestId: input.requestId, conversationId, surface: input.surface,
            workspaceId: input.editor?.kind === "saved" ? input.editor.workspaceId : undefined,
            startedAt: Date.now(), provider: input.aiModel.provider, model: versionOf(input.aiModel.modelId) }
    }

    private elapsed() { return Math.round(performance.now() - this.start) }

    readonly record: TraceWriter = value => {
        if (this.closed) return
        try {
            const parsed = traceEventSchema.safeParse(value)
            if (!parsed.success) { this.incomplete = true; return }
            const event = parsed.data
            if (event.kind === "stage") this.stage = event.stage
            if (event.kind === "tool") this.tools++
            if (event.kind === "model" && event.bytes > 0) {
                this.calls++
                this.bytes += event.bytes
                for (const key of ["inputTokens", "outputTokens"] as const) {
                    const sum = this[key]
                    this[key] = sum === undefined || event[key] === undefined ? undefined : sum + event[key]
                }
            }
            if (this.events.length === MAX_TRACE_EVENTS) { this.incomplete = true; return }
            this.events.push({ at: this.elapsed(), event })
        } catch {
            this.incomplete = true
        }
    }

    finish(sink: TraceSink, outcome: TraceSummary["outcome"], usage?: Pick<TraceSummary, "repair">,
        failure?: TraceSummary["failure"]) {
        if (this.closed) return
        this.closed = true
        try {
            if (outcome === "question" && !this.events.some(({ event }) => event.kind === "decision" &&
                !["repair", "correction", "retry", "reuse"].includes(event.reason))) {
                if (this.events.length < MAX_TRACE_EVENTS) this.events.push({ at: this.elapsed(), event: { kind: "decision", reason: "other_question" } })
                else this.incomplete = true
            }
            sink(assistantTraceSchema.parse({
                ...this.identity, elapsedMs: this.elapsed(), stage: this.stage, outcome, failure, release: releaseVersion,
                promptVersion, events: this.events, incomplete: this.incomplete,
                calls: this.calls, tools: this.tools, bytes: this.bytes,
                inputTokens: this.calls ? this.inputTokens : undefined,
                outputTokens: this.calls ? this.outputTokens : undefined, repair: usage?.repair ?? "none",
            }))
        } catch {
            // A failed telemetry write must not change the response or cause a model retry.
        }
    }
}
