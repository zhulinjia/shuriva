import { aiFailure } from "./failure.js"
import { defaultAssistantLimits, type AssistantLimits } from "./assistant-limits.js"
import type { TurnUsage } from "./turn-loop.js"

export const PLAN_BYTES = defaultAssistantLimits.promptKiB * 1024 - 512

// One immutable settings snapshot per user turn. A batch of reads is one
// model request. Local validation and deterministic binding never reserve a send.
export class TurnBudget {
    readonly limits: Readonly<AssistantLimits>
    readonly usage: TurnUsage = { requests: 0, bytes: 0, repair: "none" }
    readonly deadline: number
    #corrections = 0
    #stalls = 0
    #decisions = 0
    stopped?: "requests" | "bytes" | "tools" | "input" | "output" | "context"

    constructor(settings: AssistantLimits = defaultAssistantLimits) {
        this.limits = Object.freeze({ ...settings })
        this.deadline = performance.now() + settings.timeoutSeconds * 1000
    }

    get planBytes() { return this.limits.promptKiB * 1024 - 512 }

    get remainingRequests() {
        return Math.max(0, (this.limits.modelRequests ?? Infinity) - Math.max(this.#decisions, this.usage.requests))
    }

    withinInput(value: unknown) {
        return Buffer.byteLength(JSON.stringify(value) ?? "") <= this.limits.toolInputBytes
    }

    get canCorrect() {
        return this.#corrections < this.limits.repairs && this.remainingRequests > 0
    }

    correct() {
        if (!this.canCorrect) return false
        this.#corrections++
        return true
    }

    advanced() { this.#stalls = 0 }

    stalled() { return ++this.#stalls >= this.limits.stallLimit }

    stop(reason: NonNullable<TurnBudget["stopped"]>): never {
        this.stopped = reason
        throw aiFailure(reason === "context" || reason === "input" || reason === "output"
            ? "ai_context_too_large" : "ai_tool_budget_exhausted")
    }

    begin(prompt: object) {
        if (!this.remainingRequests) this.stop("requests")
        if (Buffer.byteLength(JSON.stringify(prompt)) > this.limits.promptKiB * 1024) this.stop("context")
        this.#decisions++
    }

    reserve(bytes: number) {
        if (this.usage.requests >= (this.limits.modelRequests ?? Infinity)) this.stop("requests")
        if (this.usage.bytes + bytes > this.limits.requestKiB * 1024) this.stop("bytes")
        this.usage.requests++
        this.usage.bytes += bytes
    }
}
