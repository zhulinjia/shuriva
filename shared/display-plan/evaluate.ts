import { displayLimits, displayPlanSchema, foldAscii, ruleCost } from "../schemas/workspace-blocks/display-plan.js"
import type { DisplayCondition } from "../schemas/workspace-blocks/display-plan.js"

export type DisplayDecision =
    | { kind: "inherit" }
    | { kind: "text"; ruleId: string; value: string }
    | { kind: "error"; code: "field_missing" | "budget_exceeded" | "invalid_input" }

function predicate(condition: DisplayCondition): (value: unknown) => boolean {
    if ("items" in condition) {
        const checks = condition.items.map(predicate)
        return condition.op === "all" ? (v) => checks.every((f) => f(v)) : (v) => checks.some((f) => f(v))
    }
    if (condition.op === "isEmpty") return (v) => v === "" || v === null
    const fold = condition.case === "asciiInsensitive"
    const expected = fold ? foldAscii(condition.expected) : condition.expected
    return (value) => {
        if (typeof value !== "string") return false
        let actual = value
        if (condition.input.op === "text.afterOnce") {
            const { separator } = condition.input
            const index = value.indexOf(separator)
            if (index <= 0 || index + separator.length === value.length || index !== value.lastIndexOf(separator)) return false
            actual = value.slice(index + separator.length)
        }
        if (fold) actual = foldAscii(actual)
        switch (condition.op) {
            case "text.eq": return actual === expected
            case "text.startsWith": return actual.startsWith(expected)
            case "text.endsWith": return actual.endsWith(expected)
            case "text.contains": return actual.includes(expected)
        }
    }
}

// One budget per component response. Reserve before evaluation so a column
// cannot be partially rewritten, even when the limit is reached on its last row.
export class DisplayPageBudget {
    #nodes: number = displayLimits.pageNodes
    #bytes: number = displayLimits.pageBytes
    readonly #encoder = new TextEncoder()

    reserve(values: readonly unknown[], nodes: number, scans: number) {
        if (values.length > displayLimits.rows || values.length * nodes > this.#nodes) return false
        let remaining = this.#bytes
        if (scans) for (const value of values) {
            if (typeof value !== "string") continue
            if (value.length * scans > remaining) return false
            remaining -= this.#encoder.encode(value).byteLength * scans
            if (remaining < 0) return false
        }
        this.#nodes -= values.length * nodes
        this.#bytes = remaining
        return true
    }
}

export function compileDisplayPlan(input: unknown) {
    const plan = displayPlanSchema.parse(input)
    const rules = plan.rules.map((rule) => ({ rule, test: predicate(rule.when), ...ruleCost(rule) }))
    const scans = rules.reduce((n, r) => n + r.scans, 0)
    const nodes = rules.reduce((n, r) => n + r.nodes, 0)

    function decide(value: unknown): DisplayDecision {
        if (value === undefined) return { kind: "error", code: "field_missing" }
        if (value !== null && typeof value !== "string" && typeof value !== "boolean"
            && !(typeof value === "number" && Number.isFinite(value))) return { kind: "error", code: "invalid_input" }
        for (const { rule, test } of rules) {
            if (test(value)) return { kind: "text", ruleId: rule.id, value: rule.then.value }
        }
        return { kind: "inherit" }
    }

    function page(values: readonly unknown[], budget = new DisplayPageBudget()): DisplayDecision[] {
        return budget.reserve(values, nodes, scans) ? values.map(decide)
            : values.map(() => ({ kind: "error", code: "budget_exceeded" }))
    }
    return { page, evaluate: (value: unknown) => page([value])[0]! }
}
