import { assistantToolEventSchema, type AssistantDiagnostics } from "../../shared/schemas/assistant-diagnostics.js"
import { assistantErrorSchema } from "../../shared/schemas/assistant-error.js"
import { taskBlocker, type AssistantTurn, type AssistantResponse } from "../../shared/schemas/assistant-turn.js"
import { TurnTrace, type TraceSink, type TraceWriter } from "./turn-trace.js"
import { traceFailure } from "./trace-events.js"
import type { TurnUsage } from "./turn-loop.js"
import type { WorkspaceToolEvent } from "./tools/types.js"

type Stage = AssistantDiagnostics["stages"][number]["stage"]
type Entry = {
    session: string
    report: AssistantDiagnostics
    start: number
    stageStart: number
}
const lifetime = 10 * 60 * 1000
const capacity = 128

function snapshot({ report, start, stageStart }: Entry, now: number): AssistantDiagnostics {
    if (report.state !== "running") return report
    const stages = report.stages.slice()
    stages[stages.length - 1] = { stage: stages.at(-1)!.stage, elapsedMs: now - stageStart }
    return { ...report, stages, elapsedMs: now - start }
}

/** Never retain model input, output, candidate data or request objects. Sessions are already hashed. */
export class TurnDiagnostics {
    readonly #entries = new Map<string, Entry>()
    readonly #cleanup = setInterval(() => this.expire(), 60_000).unref()

    constructor(private readonly now = () => Math.round(performance.now()),
        private readonly save: (report: Parameters<TraceSink>[0], draft?: string) => void = () => {}) {}

    track(input: AssistantTurn, traceId: string, draft?: string) {
        const save: TraceSink = report => this.save(report, draft)
        const timeline = new TurnTrace(input, traceId, input.conversationId)
        let counters: TurnUsage | undefined
        let lastDecision: string | undefined
        const record: TraceWriter = event => {
            if (event.kind === "decision") lastDecision = event.reason
            timeline.record(event)
        }
        return {
            record,
            usage(usage: TurnUsage) { counters = usage },
            complete: ({ blocks, proposal }: AssistantResponse): "blocked" | "question" | "succeeded" => {
                const reason = taskBlocker(blocks)
                if (reason) {
                    if (reason !== lastDecision) record({ kind: "decision", reason })
                    timeline.finish(save, "blocked", counters)
                    return "blocked"
                }
                const outcome = blocks.some(b => b.kind === "question") ? "question" : blocks.some(b => b.kind === "draft") ? "draft"
                    : proposal || blocks.some(b => b.kind === "sql" || (b.kind === "text" && b.ruleProposal)) ? "proposal" : "answer"
                timeline.finish(save, outcome, counters)
                return outcome === "question" ? "question" : "succeeded"
            },
            fail: (state: "cancelled" | "failed", error: unknown) => {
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
        if (this.#entries.size >= capacity) this.#entries.delete(this.#entries.keys().next().value!)
        this.#entries.set(traceId, entry)
        return {
            stage: (stage: Stage) => {
                if (entry.report.state !== "running" || entry.report.stages.at(-1)?.stage === stage) return
                if (!assistantErrorSchema.shape.stage.safeParse(stage).success) return
                const now = this.now()
                entry.report = snapshot(entry, now)
                entry.stageStart = now
                if (entry.report.stages.length >= 64) entry.report.stages.shift()
                entry.report.stages.push({ stage, elapsedMs: 0 })
            },
            tool: ({ tool, code, elapsedMs }: WorkspaceToolEvent) => {
                if (entry.report.state !== "running" || entry.report.tools.length >= 16) return
                const parsed = assistantToolEventSchema.safeParse({ tool, code, elapsedMs })
                if (parsed.success) entry.report.tools.push(parsed.data)
            },
            finish: (state: Exclude<AssistantDiagnostics["state"], "running">) => {
                if (entry.report.state === "running") entry.report = { ...snapshot(entry, this.now()), state }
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
