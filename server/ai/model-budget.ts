import { TurnProgress } from "./turn-progress.js"
import type { TokenUsage } from "../../shared/schemas/assistant-trace.js"
import { aiFailure } from "./failure.js"
import { defaultAssistantLimits, type AssistantLimits } from "./assistant-limits.js"
import type { TurnUsage } from "./turn-state.js"

function planCapacity(limits: AssistantLimits) {
    return limits.promptKiB * 1024 - 512
}
export const PLAN_BYTES = planCapacity(defaultAssistantLimits)

// One immutable settings snapshot per user turn. A batch of reads is one
// model request. Local validation and deterministic binding never reserve a send.
export class TurnBudget {
    readonly limits: Readonly<AssistantLimits>
    readonly usage: TurnUsage = { requests: 0, bytes: 0, repair: "none" }
    readonly deadline: number
    #corrections = 0
    readonly progress: TurnProgress
    #input = 0
    #output = 0
    #lastRequestBytes = 0
    #envelopeBytes = 0
    #projectedBytes = 0
    #projectedRequests = 0
    #reservation?: { bytes: number; output: number }
    #decisions = 0
    #pendingDecision?: () => void
    stopped?: "requests" | "bytes" | "tools" | "input" | "output" | "context" | "inputTokens" | "outputTokens" | "repairs"

    constructor(settings: AssistantLimits = defaultAssistantLimits) {
        this.progress = new TurnProgress(settings.stallLimit)
        this.limits = Object.freeze({ ...settings })
        this.deadline = performance.now() + settings.timeoutSeconds * 1000
    }

    get planBytes() { return planCapacity(this.limits) }

    get remainingBytes() { return this.limits.requestKiB * 1024 - this.usage.bytes }

    get remainingMs() { return Math.max(0, Math.floor(this.deadline - performance.now())) }

    // A token reservation uses the full wire byte count until usage arrives.
    get remainingInputBytes() {
        return Math.max(0, Math.min(this.remainingBytes, (this.limits.inputTokens ?? Infinity) - this.#input))
    }

    requestIssue(bytes: number): "bytes" | "inputTokens" | undefined {
        if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.remainingBytes) return "bytes"
        if (bytes > this.remainingInputBytes) return "inputTokens"
    }

    get remainingRequests() {
        return Math.max(0, (this.limits.modelRequests ?? Infinity) - Math.max(this.#decisions, this.usage.requests))
    }

    // A small isolated request must not mask the cost of ordinary decisions.
    get estimatedRequestBytes() {
        const { requests, bytes } = this.usage
        return requests ? Math.max(this.#lastRequestBytes, Math.ceil(bytes / requests)) : 0
    }

    // System text, tool definitions and provider encoding from the previous
    // ordinary decision. Never let an isolated request replace this estimate.
    get estimatedEnvelopeBytes() { return this.#envelopeBytes }

    // Tool catalogs and provider encoding are not a demand signal for old pages.
    get averageContextBytes() {
        return this.#projectedRequests ? this.#projectedBytes / this.#projectedRequests : undefined
    }

    // Advice for allocating optional context, never an authorization or a
    // reason to refuse a valid proposal. Only reserve() charges the actual wire.
    decisionRoom() {
        const { requests } = this.usage
        const remainingMs = this.remainingMs
        const elapsed = this.limits.timeoutSeconds * 1000 - remainingMs
        const affordable = Math.min(this.remainingRequests,
            this.estimatedRequestBytes ? Math.floor(this.remainingInputBytes / this.estimatedRequestBytes) : Infinity,
            elapsed && requests ? Math.floor(remainingMs * requests / elapsed) : Infinity)
        const delivery = 1
        return { affordable, delivery }
    }

    shouldDeliver() {
        const { affordable, delivery } = this.decisionRoom()
        return affordable <= delivery
    }

    withinInput(value: unknown) {
        return Buffer.byteLength(JSON.stringify(value) ?? "") <= this.limits.toolInputBytes
    }

    get canCorrect() {
        return this.#corrections < (this.limits.repairs ?? Infinity) && this.remainingRequests > 0
    }

    correct() {
        if (!this.canCorrect) {
            this.stopped = this.remainingRequests ? "repairs" : "requests"
            return false
        }
        this.#corrections++
        this.usage.repair = "attempted"
        return true
    }

    attempt(input: unknown, result: unknown, evidence?: unknown) {
        return this.progress.attempt(input, result, evidence)
    }

    get remainingOutputTokens() {
        return this.limits.outputTokens === null ? undefined : Math.max(0, this.limits.outputTokens - this.#output)
    }

    // Charge the full serialized input and available output until the provider
    // reports usage. Missing or duplicate callbacks cannot release extra quota.
    tokens(usage: TokenUsage) {
        const pending = this.#reservation
        if (!pending) return
        this.#reservation = undefined
        const valid = (n?: number): n is number => Number.isSafeInteger(n) && n! >= 0
        if (valid(usage.inputTokens)) this.#input += usage.inputTokens - pending.bytes
        if (valid(usage.outputTokens)) this.#output += usage.outputTokens - pending.output
    }

    stop(reason: NonNullable<TurnBudget["stopped"]>): never {
        this.stopped = reason
        throw aiFailure(reason === "context" || reason === "input" || reason === "output"
            ? "ai_context_too_large" : "ai_tool_budget_exhausted")
    }

    begin(prompt: object) {
        if (!this.remainingRequests) this.stop("requests")
        if (Buffer.byteLength(JSON.stringify(prompt)) > this.limits.promptKiB * 1024) this.stop("context")
        if (this.remainingOutputTokens === 0) this.stop("outputTokens")
        this.#decisions++
        // The transport can reject the serialized body locally and ask for a
        // smaller version. Only this unsent attempt may give back its slot.
        const cancelBeforeSend = () => {
            if (this.#pendingDecision !== cancelBeforeSend) return
            this.#pendingDecision = undefined
            this.#decisions--
        }
        this.#pendingDecision = cancelBeforeSend
        return cancelBeforeSend
    }

    reserve(bytes: number, projectedBytes?: number) {
        const issue = this.usage.requests >= (this.limits.modelRequests ?? Infinity) ? "requests"
            : this.requestIssue(bytes) ?? (this.remainingOutputTokens === 0 ? "outputTokens" : undefined)
        if (issue) {
            this.#pendingDecision?.()
            this.stop(issue)
        }
        this.#pendingDecision = undefined
        const output = this.remainingOutputTokens ?? 0
        this.#reservation = { bytes, output }
        this.#lastRequestBytes = bytes
        if (projectedBytes !== undefined) {
            this.#envelopeBytes = Math.max(0, bytes - projectedBytes)
            this.#projectedBytes += projectedBytes
            this.#projectedRequests++
        }
        this.#input += bytes
        this.#output += output
        this.usage.requests++
        this.usage.bytes += bytes
    }
}
