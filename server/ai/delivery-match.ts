import type { DeliveryFact } from "./delivery-facts.js"
import { needsField, type DeliveryTarget } from "./schemas/delivery-target.js"

type Issue = "review_target_mismatch" | "review_kind_mismatch" | "review_field_mismatch" |
    "review_scope_mismatch" | "review_role_mismatch" | "review_operator_mismatch" |
    "review_intent_mismatch" | "review_incomplete" | "review_ambiguous"

// Never guess a field, a binding, or which of several equally valid controls
// the model intended. The issue code carries no raw model input.
export function matchTarget(target: DeliveryTarget, facts: ReadonlyMap<string, DeliveryFact>): { refs: string[]; issue?: Issue } {
    const fail = (issue: Issue) => ({ refs: [], issue })
    const component = Array.from(facts.values()).filter(f => f.componentId === target.componentId)
    if (!component.length || target.queryId && !component.some(f => f.queryId === target.queryId && !f.removed))
        return fail("review_target_mismatch")
    let found = component.filter(f => f.kind === target.kind)
    if (!found.length) return fail("review_kind_mismatch")
    if (target.kind === "copy" || target.kind === "borrow" || target.sourceId) {
        found = found.filter(f => target.sourceId && f.sourceId === target.sourceId)
        if (!found.length) return fail("review_target_mismatch")
    }
    if (target.controlId) {
        found = found.filter(f => f.controlId === target.controlId)
        if (!found.length) return fail("review_target_mismatch")
    }
    if (needsField(target.kind) || target.field) {
        found = found.filter(f => target.field && f.field === target.field)
        if (!found.length) return fail("review_field_mismatch")
    }
    if (target.scope) {
        found = found.filter(f => f.scope === target.scope)
        if (!found.length) return fail("review_scope_mismatch")
    }
    if (target.operator) {
        found = found.filter(f => f.operator === target.operator)
        if (!found.length) return fail("review_operator_mismatch")
    }
    if (target.role || target.chartType) {
        found = found.filter(f => (!target.role || f.role === target.role) && (!target.chartType || f.chartType === target.chartType))
        if (!found.length) return fail("review_role_mismatch")
    }
    found = found.filter(f => !target.intent || target.intent === "present" ? !f.removed : f.change === target.intent)
    if (!found.length) return fail("review_intent_mismatch")
    // A visible field does not prove a user-confirmed script.
    if (target.check === "transform") return fail("review_incomplete")
    if (target.minEntries && (target.kind !== "recordSections" || !found.some(f => (f.entries ?? 0) >= target.minEntries!))) {
        return fail("review_incomplete")
    }
    if (found.length !== 1) return fail("review_ambiguous")
    return { refs: [found[0]!.ref] }
}
