import { hasRemainingTasks, requiresDraftReview } from "../../shared/schemas/task-progress.js"
import type { AssistantDiagnostics } from "../../shared/schemas/assistant-diagnostics.js"
import { publicToolEvent } from "./activity.js"
import { assistantErrorSchema } from "../../shared/schemas/assistant-error.js"
import { taskBlocker, type AssistantTurn, type AssistantResponse } from "../../shared/schemas/assistant-turn.js"
import { TurnTrace, type ExecutionSink, type TraceSink, type TraceWriter } from "./turn-trace.js"
import { ExecutionJournal } from "./execution-journal.js"
import { traceFailure } from "./trace-events.js"
import type { TurnUsage } from "./turn-state.js"
import type { WorkspaceToolEvent } from "./tools/types.js"

type Stage = AssistantDiagnostics["stages"][number]["stage"]
type Entry = {
    session: string
    report: AssistantDiagnostics
    start: number
    stageStart: number
}
const lifetime = 10 * 60 * 1000

function snapshot({ report, start, stageStart }: Entry, now: number): AssistantDiagnostics {
    if (report.state !== "running") return report
    const stages = report.stages.slice()
    stages[stages.length - 1] = { stage: stages.at(-1)!.stage, elapsedMs: now - stageStart }
    return { ...report, stages, elapsedMs: now - start }
}

/** Live diagnostics hold metadata only. Protected execution details go directly to the separate journal. */
export class TurnDiagnostics {
    readonly #entries = new Map<string, Entry>()
    readonly #cleanup = setInterval(() => this.expire(), 60_000).unref()

    constructor(private readonly now = () => Math.round(performance.now()),
        private readonly save: (report: Parameters<TraceSink>[0], draft?: string) => void = () => {},
        private readonly execution?: ExecutionSink) {}

    track(input: AssistantTurn, traceId: string, draft?: string) {
        const save: TraceSink = report => this.save(report, draft)
        const timeline = new TurnTrace(input, traceId, input.conversationId, this.execution, draft)
        const journal = this.execution && new ExecutionJournal(input, timeline.detail)
        let counters: TurnUsage | undefined
        let lastDecision: string | undefined
        const record: TraceWriter = event => {
            if (event.kind === "decision") lastDecision = event.reason
            timeline.record(event)
        }
        return {
            record, journal,
            usage(usage: TurnUsage) { counters = usage },
            complete: ({ blocks, proposal, feedback }: AssistantResponse) => {
                const reason = taskBlocker(blocks)
                if (reason) {
                    if (reason !== lastDecision) record({ kind: "decision", reason })
                    timeline.finish(save, "blocked", counters, undefined, { notices: feedback?.notices.length || undefined })
                    return "blocked" as const
                }
                const followUp = blocks.some(b => b.kind === "question")
                const delivery = blocks.some(b => b.kind === "draft") ? "draft"
                    : proposal || feedback?.dictionaryProposal || blocks.some(b => b.kind === "sql") ? "proposal"
                    : followUp ? undefined : "answer"
                // Source warnings do not determine whether a draft was interrupted.
                const incomplete = feedback?.taskProgress && (delivery === "draft"
                    ? requiresDraftReview(feedback.taskProgress) : hasRemainingTasks(feedback.taskProgress))
                const outcome = delivery && incomplete ? "partial" : delivery ?? "question"
                timeline.finish(save, outcome, counters, undefined, {
                    delivery, followUp: delivery && followUp ? true : undefined, notices: feedback?.notices.length || undefined,
                })
                return outcome === "draft" || outcome === "proposal" ? "succeeded" as const : outcome
            },
            fail: (state: "cancelled" | "failed", error: unknown) => {
                journal?.failure("turn", error)
                timeline.finish(save, state, counters, state === "failed" ? traceFailure(error) : undefined)
            },
        }
    }

    private expire() {
        const threshold = this.now() - lifetime
        for (const [key, entry] of this.#entries) if (entry.start <= threshold) this.#entries.delete(key)
    }

    start(session: string, requestId: string, traceId: string) {
        const start = this.now()
        const entry: Entry = {
            session, start, stageStart: start,
            report: { requestId, traceId, state: "running", elapsedMs: 0, stages: [{ stage: "input", elapsedMs: 0 }], tools: [] },
        }
        this.expire()
        this.#entries.set(traceId, entry)
        return {
            adjustingFilters(active: boolean) {
                if (active && entry.report.state === "running") entry.report.adjustingFilters = true
                else delete entry.report.adjustingFilters
            },
            stage: (stage: Stage) => {
                if (entry.report.state !== "running" || entry.report.stages.at(-1)?.stage === stage) return
                if (!assistantErrorSchema.shape.stage.safeParse(stage).success) return
                if (stage === "delivery") delete entry.report.adjustingFilters
                const now = this.now()
                entry.report = snapshot(entry, now)
                entry.stageStart = now
                entry.report.stages.push({ stage, elapsedMs: 0 })
            },
            tool: (event: WorkspaceToolEvent) => {
                if (entry.report.state !== "running") return
                const parsed = publicToolEvent.safeParse(event)
                if (!parsed.success) return
                entry.report.tools.push(parsed.data)
            },
            finish: (state: Exclude<AssistantDiagnostics["state"], "running">, reason?: AssistantDiagnostics["reason"]) => {
                delete entry.report.adjustingFilters
                if (entry.report.state === "running") entry.report = { ...snapshot(entry, this.now()), state, ...(reason && { reason }) }
            },
        }
    }

    read(session: string, requestId: string, traceId?: string) {
        this.expire()
        // Only the server-generated trace distinguishes simultaneous or retried submissions with the same client ID.
        const entry = traceId ? this.#entries.get(traceId) : [...this.#entries.values()].findLast(
            item => item.session === session && item.report.requestId === requestId)
        if (!entry || entry.session !== session || entry.report.requestId !== requestId) return
        return snapshot(entry, this.now())
    }

    clearSession(session: string) {
        for (const [key, entry] of this.#entries) if (entry.session === session) this.#entries.delete(key)
    }

    dispose() {
        clearInterval(this.#cleanup)
        this.#entries.clear()
    }
}
