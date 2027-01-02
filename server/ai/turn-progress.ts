import type { Feedback } from "./validation-feedback.js"
import type { Turn, Progress, Call } from "./turn-state.js"
import { createHash } from "node:crypto"
import type { WorkspaceToolResult } from "./tools/types.js"
import { modelToolSchema } from "../../shared/schemas/assistant-trace.js"

type Rejection = Extract<WorkspaceToolResult<unknown>, { ok: false }>

// Object key order is immaterial. Preserve array order, literals, SQL and bindings.
// Never persist these keys or export them to the model, logs or browser.
function fingerprint(input: unknown, exact = false) {
    const hash = createHash("sha256")
    let complete = true
    const visit = (value: unknown, depth = 0): void => {
        if (depth > 64) { complete = false; hash.update("depth_limit"); return }
        if (!value || typeof value !== "object") {
            hash.update(JSON.stringify(value) ?? "undefined")
        } else if (Array.isArray(value)) {
            hash.update("[")
            for (const child of value) { visit(child, depth + 1); hash.update(",") }
            hash.update("]")
        } else {
            hash.update("{")
            for (const key of Object.keys(value).sort()) {
                hash.update(JSON.stringify(key))
                visit(Reflect.get(value, key), depth + 1)
                hash.update(",")
            }
            hash.update("}")
        }
    }
    visit(input)
    return complete || !exact ? hash.digest("hex") : undefined
}

export function attemptKey(input: unknown) {
    return fingerprint(input)!
}

export function exactAttemptKey(input: unknown) {
    return fingerprint(input, true)
}

export function rejectedField(args: Call["args"], { path, code, allowedProperties }: Feedback) {
    let value: unknown = args
    for (const key of path) {
        if (key === "*" || !value || typeof value !== "object" || !Object.hasOwn(value, key)) return
        value = Reflect.get(value, key)
    }
    if (!value || typeof value !== "object") return value
    if (code === "unrecognized_keys") return Object.keys(value).filter(key => !allowedProperties?.includes(key)).sort()
    if (Array.isArray(value) && (code === "too_small" || code === "too_big")) return value.length
    if (!path.length) return
    if (path[0] === "candidate" && path.length === 1 && code === "custom") {
        // A document-level rule has no rejected leaf. Ignore cosmetic edits.
        return ["queries", "components"].map(key => {
            const items: unknown = Reflect.get(value, key)
            return Array.isArray(items) && items.map(item => item?.id)
        })
    }
    return value
}

// The public batch diagnostic truncates long catalogs. Compare the full
// combination locally, ignoring order, arguments and provider call IDs.
export function batchAttempt(names: readonly string[]) {
    return attemptKey(names.map(name => modelToolSchema.safeParse(name).data ?? "unknown_tool").sort())
}

// The same submission is only equivalent under the same validation inputs.
// Exact reuse includes the call. Trend detection uses only the rejected fields.
export function failureContext(turn: Turn, progress: Progress, step: Call) {
    const evidence = progress.reads.dependencies(step)
    const bindings = evidence && turn.workingMemory?.presentedFields(step.args.sourceId) ? [...evidence, "knownDatasets"] : evidence
    if (step.tool !== "propose_workspace") return [bindings]
    return [bindings, turn.delivery, step.stage,
        turn.checkpoint?.ref, turn.checkpoint?.stage, turn.targetId]
}

// Changing sibling reads or the order of the same failures is not progress.
// A new fact from any affected source can change the result of a retry.
export function failedBatch(turn: Turn, progress: Progress, calls: Call[]) {
    return { failedChecks: calls.map(call => attemptKey([call, failureContext(turn, progress, call)])).sort() }
}

// A failed preflight, an interrupted probe or an unclassified upstream failure
// is not evidence that another attempt will fail. Only reuse local diagnostics.
function reusable(failure: Rejection) {
    if (failure.code !== "invalid_input" && failure.code !== "invalid_draft") return false
    if (failure.issues?.length) return failure.issues.every(issue =>
        !issue.targetBlocked && issue.code !== "unconfirmed_query_value" && issue.diagnostic?.stage !== "prepare" &&
        issue.diagnostic?.code !== "unavailable_dependency")
    return failure.validation?.length && failure.validation.every(issue =>
        (issue.stage === "contract" || issue.stage === "analysis" || issue.stage === "binding") &&
        issue.code !== "unavailable_dependency")
}

// An unrelated lookup can advance exploration without repairing a known
// failure. Callers key those failures by the evidence they actually depend on.
export class TurnProgress {
    readonly #attempts = new Map<string, number | "stalled">()
    readonly #rejections = new Map<string, Rejection>()
    #repeats = 0
    #lastRead?: string
    #failureRepeats = 0
    readonly #limit: number

    constructor(limit: number) { this.#limit = limit }

    #stalled(repeats: number) { return repeats >= this.#limit }

    get lastChanceToAdvance() { return this.#stalled(Math.max(this.#repeats, this.#failureRepeats) + 1) }
    get repeatedFailure() { return this.#failureRepeats > 0 }
    get repeatedRead() { return this.#lastRead }

    // Reaching the threshold can prompt a change of strategy. Keep the
    // counter intact so the next duplicate cannot renew that opportunity.
    get atReadLimit() { return !!this.#lastRead && this.#repeats === this.#limit }
    get atFailureLimit() { return this.repeatedFailure && Math.max(this.#repeats, this.#failureRepeats) === this.#limit }

    attempt(input: unknown, outcome: unknown, evidence?: unknown) {
        const key = attemptKey([input, outcome, evidence])
        const previous = this.#attempts.get(key) ?? 0
        if (previous) {
            const advancing = this.duplicate()
            // Alternating already failed actions can reach the consecutive
            // threshold before this individual failure reaches its own limit.
            // A later, unrelated lookup cannot grant the same recovery twice.
            if (previous === "stalled") return false
            this.#failureRepeats = previous
            const allowed = advancing && !this.#stalled(previous)
            this.#attempts.set(key, allowed ? previous + 1 : "stalled")
            return allowed
        }
        this.#attempts.set(key, 1)
        this.advanced()
        return true
    }

    // Both explicit recall and an implicit cache hit advance once per restored page.
    read(advanced: boolean, tool?: string) {
        if (!advanced) {
            const advancing = this.duplicate()
            this.#lastRead = tool
            return advancing
        }
        this.advanced()
        return true
    }

    duplicate() {
        this.#lastRead = undefined
        this.#failureRepeats = 0
        return !this.#stalled(++this.#repeats)
    }

    advanced() {
        this.#repeats = 0
        this.#lastRead = undefined
        this.#failureRepeats = 0
    }

    observed() {
        this.advanced()
        this.#attempts.clear()
        this.#rejections.clear()
    }

    remember(input: unknown, failure: Rejection) {
        if (!reusable(failure)) return
        const key = fingerprint(input, true)
        if (key) this.#rejections.set(key, failure)
    }

    previous(input: unknown) {
        if (!this.#rejections.size) return
        const key = fingerprint(input, true)
        return key ? this.#rejections.get(key) : undefined
    }
}
