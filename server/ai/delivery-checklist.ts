import type { ReviewIssue } from "../../shared/schemas/assistant-trace.js"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import { proofOf, type DeliveryFact } from "./delivery-facts.js"
import { tasksOf } from "./delivery-goal.js"
import { matchTarget } from "./delivery-match.js"
import { needsField, type DeliveryTarget } from "./schemas/delivery-target.js"
import { reviewEnvelopeSchema, reviewIdSchema, reviewItemSchema, type Delivery, type ReviewItem } from "./schemas/delivery.js"
import type { Turn } from "./turn-state.js"

type Item = TaskProgress["items"][number]
type Kind = DeliveryTarget["kind"]
type Facts = ReadonlyMap<string, DeliveryFact>
export type ReviewIssueDetail = { issue: ReviewIssue; actualKind?: Kind }
export type Expected = {
    taskId: string
    requirement: string
    kind?: Kind
    possibleRefs: string[]
    issue?: ReviewIssue
}

// Plan conservatively before evidence exists. During split recovery reserve
// a review only for declared obligations, otherwise keep room for the draft.
export function reviewPolicy({ delivery, priorTaskProgress, targets }: Pick<Turn, "delivery" | "priorTaskProgress" | "targets">) {
    const mandatory = !!(delivery?.allOrNothing || (delivery?.requirements.length ?? 0) > 1 ||
        priorTaskProgress || (targets?.length ?? 0) > 1)
    const display = !!targets?.some(target => target.check === "display")
    const mapping = delivery?.goal === "create" && targets?.some(t => t.kind === "dictionary" || t.kind === "color")
    return {
        mandatory,
        reserve: mandatory || display,
        reserveRecovery: !!delivery && mandatory,
        checkEvidence: display || !!mapping,
    }
}

export function expectedItems(turn: Turn, delivery: Delivery, facts: Facts): Expected[] {
    const available = Array.from(facts.values())
    const multiple = available.filter(f => f.kind === "component").length > 1
    return tasksOf(turn, delivery).map(({ requirement, id: taskId, proof }) => {
        const targets = turn.targets?.filter(target => target.taskId === taskId) ?? []
        const kind = proof ?? targets[0]?.kind
        const base = { taskId, requirement, kind }
        if (!targets.length) {
            // A single, unambiguous structural fact may stand alone. Field
            // bindings and repeated kinds must be named before the review.
            const choices = available.filter(f => !f.removed && f.kind === kind)
            const ambiguous = !kind || needsField(kind) || choices.length > 1 ||
                multiple && kind !== "copy" || delivery.requirements.filter(t => t.proof === kind).length > 1
            return { ...base, possibleRefs: ambiguous ? [] : choices.map(f => f.ref),
                ...(ambiguous && { issue: "review_ambiguous" as const }) }
        }
        const matched = targets.map(t => matchTarget(t, facts))
        const issue = matched.find(m => m.issue)?.issue
        const possibleRefs = [...new Set(matched.flatMap(m => m.refs))]
        if (!issue && !possibleRefs.some(ref => facts.get(ref)?.kind === kind))
            return { ...base, possibleRefs: [], issue: "review_kind_mismatch" as const }
        return { ...base, possibleRefs, ...(issue && { issue }) }
    })
}

export function pendingItem(turn: Turn, { taskId: id, requirement }: Expected, expected: Expected[]): Item {
    const existing = turn.taskProgress?.items.find(p => p.id === id) ?? turn.priorTaskProgress?.items.find(p => p.id === id)
    const deps = existing?.dependsOn?.filter(dep => expected.some(e => e.taskId === dep))
    return { id, requirement, status: "in_progress", ...(deps?.length && { dependsOn: deps }) }
}

function checkItem(item: ReviewItem, expected: Expected, facts: Facts): Item | ReviewIssueDetail {
    if (item.status !== "completed") {
        const { taskId: id, ...summary } = item
        return { id, ...summary, requirement: expected.requirement }
    }
    const { taskId: id, refs, status } = item
    if (expected.issue) return { issue: expected.issue }
    const evidence = []
    for (const ref of refs) {
        const fact = facts.get(ref)
        if (!fact) return { issue: "review_ref_unknown" }
        if (!expected.possibleRefs.includes(ref)) {
            const same = expected.possibleRefs.map(r => facts.get(r)!).filter(f => f.kind === fact.kind)
            const here = same.filter(f => f.componentId === fact.componentId)
            const issue = !same.length ? "review_kind_mismatch" : !here.length ? "review_target_mismatch" :
                !here.some(f => f.field === fact.field) ? "review_field_mismatch" :
                !here.some(f => f.role === fact.role) ? "review_role_mismatch" :
                !here.some(f => f.scope === fact.scope) ? "review_scope_mismatch" :
                !here.some(f => f.operator === fact.operator) ? "review_operator_mismatch" : "review_target_mismatch"
            return { issue, actualKind: fact.kind }
        }
        evidence.push(proofOf(fact))
    }
    if (!refs.length || new Set(refs).size !== refs.length || refs.length !== expected.possibleRefs.length)
        return { issue: "review_incomplete" }
    return { id, status, requirement: expected.requirement, componentIds: [...new Set(evidence.map(f => f.componentId))], evidence }
}

// Only verified entries survive into a second pass. Indexing by immutable task
// ID prevents a missing, reordered or duplicate item shifting other proofs.
export function checkReview(raw: unknown, expected: Expected[], facts: Facts, accepted: Map<string, Item>,
    reject: (target: Expected, error: ReviewIssueDetail) => void) {
    const result = reviewEnvelopeSchema.safeParse(raw)
    const groups = new Map<string, unknown[]>()
    let unknown = false
    for (const entry of result.data?.items ?? []) {
        const id = reviewIdSchema.safeParse(entry).data?.taskId
        if (!id || !expected.some(e => e.taskId === id)) {
            unknown = true
            continue
        }
        groups.set(id, [...groups.get(id) ?? [], entry])
    }
    for (const target of expected) {
        const group = groups.get(target.taskId)
        if (!result.success) {
            reject(target, { issue: "review_schema_invalid" })
            continue
        }
        if (group?.length !== 1) {
            reject(target, { issue: group ? "review_item_duplicate" : "review_item_missing" })
            continue
        }
        const parsed = reviewItemSchema.safeParse(group[0])
        const checked = parsed.success ? checkItem(parsed.data, target, facts) : { issue: "review_schema_invalid" as const }
        if ("issue" in checked) reject(target, checked)
        else accepted.set(target.taskId, checked)
    }
    return { decision: result.data?.decision, extra: unknown, countMismatch: result.success && result.data.items.length !== expected.length }
}
