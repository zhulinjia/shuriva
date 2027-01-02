import { createHash, randomBytes } from "node:crypto"
import { assistantTraceSchema, traceIssueSchema, traceEventSchema, tokenUsageSchema, type TokenUsage, type AssistantTrace,
    type TraceEvent, type TraceSummary } from "../../shared/schemas/assistant-trace.js"
import type { AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import type { AgentLogEntry, AgentLogStep } from "../../shared/schemas/agent-log.js"
import { releaseVersion } from "../operations/readiness.js"
import { FAILURE_EXPLANATION_PROMPT, STATISTIC_LABELS_PROMPT, TRANSFORM_PLAN_PROMPT,
    TRANSFORM_SOURCE_PROMPT, WORKSPACE_SYSTEM_PROMPT, workspaceActions, workspaceGuides } from "./prompt.js"

export function versionOf(value: string) {
    return createHash("sha256").update(value).digest("hex").slice(0, 16)
}
const instance = randomBytes(8).toString("hex")
const promptVersion = versionOf(JSON.stringify([WORKSPACE_SYSTEM_PROMPT, workspaceActions, workspaceGuides, STATISTIC_LABELS_PROMPT,
    TRANSFORM_PLAN_PROMPT, TRANSFORM_SOURCE_PROMPT, FAILURE_EXPLANATION_PROMPT]))
const tokenKeys = tokenUsageSchema.keyof().options
function countTokens(total: TokenUsage, calls: number, event: TokenUsage, keys: (keyof TokenUsage)[]) {
    for (const key of keys) {
        const sum = calls === 1 ? 0 : total[key]
        total[key] = sum === undefined || event[key] === undefined ? undefined : sum + event[key]
    }
}

export type TraceSink = (report: AssistantTrace) => void
export type TraceWriter = (event: TraceEvent) => void
export type ExecutionSink = {
    beginTrace(report: AssistantTrace, draft?: string): void
    appendTrace(traceId: string, entry: AgentLogEntry): void
}

// The ordinary report holds only validated metadata. Protected details are streamed separately.
export class TurnTrace {
    private readonly start = performance.now()
    private readonly events: AssistantTrace["events"] = []
    private readonly identity: Pick<TraceSummary, "traceId" | "requestId" | "conversationId" | "surface" | "workspaceId" | "startedAt" | "provider" | "model">
    private stage: TraceSummary["stage"] = "input"
    private sequence = 0
    private calls = 0
    private tools = 0
    private bytes = 0
    private readonly tokens: TokenUsage = {}
    private readonly correctionUsage: NonNullable<AssistantTrace["correctionUsage"]> = { local: 0, resubmit: 0, calls: 0 }
    private incomplete = false
    private closed = false

    constructor(input: Pick<AssistantTurn, "requestId" | "surface" | "aiModel" | "editor">, traceId: string, conversationId = traceId,
        private readonly execution?: ExecutionSink, draft?: string) {
        this.identity = { traceId, requestId: input.requestId, conversationId, surface: input.surface,
            workspaceId: input.editor?.kind === "saved" ? input.editor.workspaceId : undefined,
            startedAt: Date.now(), provider: input.aiModel.provider, model: versionOf(input.aiModel.modelId) }
        try {
            execution?.beginTrace({ ...this.identity, elapsedMs: 0, stage: "input", outcome: "partial", release: releaseVersion,
                promptVersion, instance, events: [], incomplete: true, calls: 0, tools: 0, bytes: 0, repair: "none" }, draft)
        } catch { this.incomplete = true }
    }

    private elapsed() { return Math.round(performance.now() - this.start) }

    private append(event: TraceEvent | AgentLogStep) {
        const at = this.elapsed()
        if (event.kind !== "detail") this.events.push({ at, event })
        try {
            this.execution?.appendTrace(this.identity.traceId, { seq: ++this.sequence, at, event })
        } catch { this.incomplete = true }
    }

    readonly detail = (event?: AgentLogStep) => {
        if (this.closed) return
        if (event) this.append(event)
        else this.incomplete = true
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
                // Count every dispatched decision for a rejected revision, including
                // metadata reads. Missing provider totals remain unknown.
                if (event.correction) {
                    const usage = this.correctionUsage
                    if (event.correction !== "other") usage[event.correction]++
                    usage.calls++
                    countTokens(usage, usage.calls, event, ["inputTokens", "outputTokens"])
                }
            }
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
                !["repair", "correction", "retry", "reuse"].includes(event.reason))) {
                this.append({ kind: "decision", reason: "other_question" })
            }
            const report = assistantTraceSchema.parse({
                ...this.identity, ...delivery, elapsedMs: this.elapsed(), stage: this.stage, outcome, failure, release: releaseVersion,
                promptVersion, instance, events: this.events, incomplete: this.incomplete,
                calls: this.calls, tools: this.tools, bytes: this.bytes,
                ...(this.correctionUsage.calls && { correctionUsage: this.correctionUsage }),
                ...this.tokens, repair: usage?.repair ?? "none",
            })
            sink(report)
        } catch {
            // A failed telemetry write must not change the response or cause a model retry.
        }
    }
}
