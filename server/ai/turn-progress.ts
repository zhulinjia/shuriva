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

// The public batch diagnostic truncates long catalogs. Compare the full
// combination locally, ignoring order, arguments and provider call IDs.
export function batchAttempt(names: readonly string[]) {
    return attemptKey(names.map(name => modelToolSchema.safeParse(name).data ?? "unknown_tool").sort())
}

// The same submission is only equivalent under the same validation inputs.
// Exact reuse includes the call. Trend detection uses only the rejected fields.
export function failureContext(turn: Turn, progress: Progress, step: Call) {
    const bindings = progress.reads.dependencies(step)
    if (step.tool !== "propose_workspace") return [progress.editPlan, bindings]
    return [progress.editPlan, bindings, turn.delivery, turn.targets, step.stage,
        turn.checkpoint?.ref, turn.checkpoint?.stage, turn.targetId, turn.candidates.remainingPlan]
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
    readonly #attempts = new Map<string, number>()
    readonly #rejections = new Map<string, Rejection>()
    #repeats = 0
    readonly #limit: number

    constructor(limit: number) { this.#limit = limit }

    #stalled(repeats: number) { return repeats >= this.#limit }

    get lastChanceToAdvance() { return this.#stalled(this.#repeats + 1) }

    attempt(input: unknown, outcome: unknown, evidence?: unknown) {
        const key = attemptKey([input, outcome, evidence])
        const previous = this.#attempts.get(key) ?? 0
        this.#attempts.set(key, previous + 1)
        if (previous) return this.duplicate() && !this.#stalled(previous)
        this.advanced()
        return true
    }

    // Both explicit recall and an implicit cache hit advance once per restored page.
    read(advanced: boolean) {
        if (!advanced) return this.duplicate()
        this.advanced()
        return true
    }

    duplicate() { return !this.#stalled(++this.#repeats) }

    advanced() { this.#repeats = 0 }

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
