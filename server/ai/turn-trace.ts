import { createHash, randomBytes } from "node:crypto"
import { MAX_TRACE_EVENTS, assistantTraceSchema, traceIssueSchema, traceEventSchema, tokenUsageSchema, type TokenUsage, type AssistantTrace,
    type TraceEvent, type TraceSummary } from "../../shared/schemas/assistant-trace.js"
import type { AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { releaseVersion } from "../operations/readiness.js"
import { EDIT_PLAN_PROMPT, FAILURE_EXPLANATION_PROMPT, REVIEW_SYSTEM_PROMPT, STATISTIC_LABELS_PROMPT, TRANSFORM_PLAN_PROMPT,
    TRANSFORM_SOURCE_PROMPT, WORKSPACE_SYSTEM_PROMPT } from "./prompt.js"

export function versionOf(value: string) {
    return createHash("sha256").update(value).digest("hex").slice(0, 16)
}
const instance = randomBytes(8).toString("hex")
const promptVersion = versionOf(JSON.stringify([WORKSPACE_SYSTEM_PROMPT, EDIT_PLAN_PROMPT, STATISTIC_LABELS_PROMPT,
    TRANSFORM_PLAN_PROMPT, TRANSFORM_SOURCE_PROMPT, REVIEW_SYSTEM_PROMPT, FAILURE_EXPLANATION_PROMPT]))
const tokenKeys = tokenUsageSchema.keyof().options
function countTokens(total: TokenUsage, calls: number, event: TokenUsage, keys: (keyof TokenUsage)[]) {
    for (const key of keys) {
        const sum = calls === 1 ? 0 : total[key]
        total[key] = sum === undefined || event[key] === undefined ? undefined : sum + event[key]
    }
}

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
    private readonly tokens: TokenUsage = {}
    private readonly correctionUsage: NonNullable<AssistantTrace["correctionUsage"]> = { local: 0, resubmit: 0, calls: 0 }
    private readonly reviewUsage: NonNullable<AssistantTrace["reviewUsage"]> = {
        initial: { calls: 0, items: 0, elapsedMs: 0 }, local: { calls: 0, items: 0, elapsedMs: 0 },
    }
    private incomplete = false
    private closed = false

    constructor(input: Pick<AssistantTurn, "requestId" | "surface" | "aiModel" | "editor">, traceId: string, conversationId = traceId) {
        this.identity = { traceId, requestId: input.requestId, conversationId, surface: input.surface,
            workspaceId: input.editor?.kind === "saved" ? input.editor.workspaceId : undefined,
            startedAt: Date.now(), provider: input.aiModel.provider, model: versionOf(input.aiModel.modelId) }
    }

    private elapsed() { return Math.round(performance.now() - this.start) }

    private append(event: TraceEvent) {
        // Retain initial context and the latest decisions, including the terminal reason.
        if (this.events.length === MAX_TRACE_EVENTS) {
            this.events.splice(MAX_TRACE_EVENTS / 2, 1)
            this.incomplete = true
        }
        this.events.push({ at: this.elapsed(), event })
    }

    readonly record: TraceWriter = value => {
        if (this.closed) return
        try {
            const parsed = traceEventSchema.safeParse(value.kind === "decision" && value.issue !== undefined
                ? { ...value, issue: traceIssueSchema.safeParse(value.issue).data } : value)
            if (!parsed.success) { this.incomplete = true; return }
            const event = parsed.data
            if (event.kind === "stage") this.stage = event.stage
            if (event.kind === "tool") this.tools++
            if (event.kind === "model" && event.bytes > 0) {
                this.calls++
                this.bytes += event.bytes
                event.cumulativeBytes = this.bytes
                countTokens(this.tokens, this.calls, event, tokenKeys)
                if (event.review) {
                    const usage = this.reviewUsage[event.review.phase]
                    usage.calls++
                    usage.items += event.review.items
                    usage.elapsedMs += event.elapsedMs
                    countTokens(usage, usage.calls, event, ["inputTokens", "outputTokens"])
                }
                // Count every dispatched decision for a rejected revision, including
                // metadata reads. Missing provider totals remain unknown.
                if (event.correction) {
                    const usage = this.correctionUsage
                    if (event.correction !== "other") usage[event.correction]++
                    usage.calls++
                    countTokens(usage, usage.calls, event, ["inputTokens", "outputTokens"])
                }
            }
            const last = this.events.at(-1)?.event
            if (event.kind === "decision" && last?.kind === "decision" && event.reason === last.reason &&
                last.detail && !event.detail) return
            this.append(event)
        } catch {
            this.incomplete = true
        }
    }

    finish(sink: TraceSink, outcome: TraceSummary["outcome"], usage?: Pick<TraceSummary, "repair">,
        failure?: TraceSummary["failure"], delivery?: Pick<TraceSummary, "delivery" | "followUp" | "notices">) {
        if (this.closed) return
        this.closed = true
        try {
            if (outcome === "question" && !this.events.some(({ event }) => event.kind === "decision" &&
                !["repair", "correction", "retry", "reuse", "review"].includes(event.reason))) {
                this.append({ kind: "decision", reason: "other_question" })
            }
            const report = assistantTraceSchema.parse({
                ...this.identity, ...delivery, elapsedMs: this.elapsed(), stage: this.stage, outcome, failure, release: releaseVersion,
                promptVersion, instance, events: this.events, incomplete: this.incomplete,
                calls: this.calls, tools: this.tools, bytes: this.bytes,
                ...(this.correctionUsage.calls && { correctionUsage: this.correctionUsage }),
                ...((this.reviewUsage.initial.calls || this.reviewUsage.local.calls) && { reviewUsage: this.reviewUsage }),
                ...this.tokens, repair: usage?.repair ?? "none",
            })
            // Reserve room for later attribution of an unsaved draft to its workspace.
            while (report.events.length > 2 && Buffer.byteLength(JSON.stringify(report)) > 32_700) {
                report.events.splice(Math.floor(report.events.length / 2), Math.ceil(report.events.length / 8))
                report.incomplete = true
            }
            sink(report)
        } catch {
            // A failed telemetry write must not change the response or cause a model retry.
        }
    }
}
