import { createHash } from "node:crypto"
import type { WorkspaceToolResult } from "./tools/types.js"

type Rejection = Extract<WorkspaceToolResult<unknown>, { ok: false }>

// Object key order is immaterial. Preserve array order, literals, SQL and bindings.
// Never persist these keys or export them to the model, logs or browser.
export function attemptKey(input: unknown) {
    const hash = createHash("sha256")
    const visit = (value: unknown, depth = 0): void => {
        if (depth > 64) { hash.update("depth_limit"); return }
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
    return hash.digest("hex")
}

// An unrelated lookup can advance exploration without repairing a known
// failure. Callers key those failures by the evidence they actually depend on.
export class TurnProgress {
    readonly #attempts = new Map<string, number>()
    readonly #rejections = new Map<string, Rejection>()
    #repeats = 0
    #proposal?: { key: string; repeats: number }
    readonly #limit: number

    constructor(limit: number) { this.#limit = limit }

    #stalled(repeats: number) { return repeats >= this.#limit }

    get lastChanceToAdvance() { return this.#stalled(this.#repeats + 1) }

    // A proposal has a separate identity. Looking up other metadata doesn't
    // repair its binding. Only a different proposal key restarts this count.
    proposalStalled(key: string) {
        const repeats = this.#proposal?.key === key ? this.#proposal.repeats + 1 : 0
        this.#proposal = { key, repeats }
        return this.#stalled(repeats)
    }

    attempt(input: unknown, outcome: unknown, evidence?: unknown) {
        const key = attemptKey([input, outcome, evidence])
        const previous = this.#attempts.get(key) ?? 0
        this.#attempts.set(key, previous + 1)
        if (previous) return this.duplicate() && !this.#stalled(previous)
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

    remember(input: unknown, failure: Rejection) { this.#rejections.set(attemptKey(input), failure) }
    previous(input: unknown) { return this.#rejections.get(attemptKey(input)) }
}
