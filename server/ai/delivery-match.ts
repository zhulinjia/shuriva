import type { DeliveryFact } from "./delivery-facts.js"
import { needsField, type DeliveryTarget } from "./schemas/delivery-target.js"

type Issue = "review_target_mismatch" | "review_kind_mismatch" | "review_field_mismatch" |
    "review_scope_mismatch" | "review_role_mismatch" | "review_operator_mismatch" |
    "review_intent_mismatch" | "review_incomplete" | "review_ambiguous"

function countsMatch(target: DeliveryTarget, fact: DeliveryFact, facts: DeliveryFact[]) {
    if (!target.colors && target.minEntries === undefined && target.minDistinct === undefined) return true
    if (fact.kind !== "dictionary" && fact.kind !== "color" && fact.kind !== "recordSections") return false
    // A conditional style cannot make up for a missing or duplicated colour in
    // the dictionary. Only compare counts for this field on this component.
    const counted = fact.kind === "color" && facts.find(item => item.kind === "dictionary" &&
        item.field === fact.field && item.removed === fact.removed) || fact
    if (target.minEntries && (counted.entries ?? 0) < target.minEntries) return false
    if (target.minDistinct && (counted.distinct ?? 0) < target.minDistinct) return false
    if (target.colors === "none") return counted.kind === "dictionary" && counted.colored === 0 &&
        !facts.some(item => item.kind === "color" && item.field === fact.field && item.removed === fact.removed)
    if (target.colors === "distinct") return (counted.distinct ?? 0) >= 2 &&
        counted.distinct === counted.colored && (counted.entries === undefined || counted.entries === counted.colored)
    return true
}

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
    if (target.check === "display") {
        found = found.filter(f => f.display && (target.intent !== "changed" || f.displayChanged === true))
        if (!found.length) return fail("review_incomplete")
    }
    found = found.filter(f => countsMatch(target, f, component))
    if (!found.length) return fail("review_incomplete")
    if (found.length !== 1) return fail("review_ambiguous")
    const fact = found[0]!
    const refs = [fact.ref]
    // A distinct-colour dictionary is one target with two independently
    // verifiable facts. Bind both on the same visible output and role.
    if (target.colors === "distinct" && target.kind === "dictionary") {
        const color = component.find(item => item.kind === "color" && item.field === fact.field &&
            item.role === fact.role && !item.removed)
        if (!color) return fail("review_incomplete")
        refs.push(color.ref)
    }
    return { refs }
}
