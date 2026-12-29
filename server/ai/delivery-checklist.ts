import type { ReviewIssue } from "../../shared/schemas/assistant-trace.js"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import { proofOf, type DeliveryFact } from "./delivery-facts.js"
import { tasksOf } from "./delivery-goal.js"
import { matchTarget } from "./delivery-match.js"
import type { DeliveryTarget } from "./schemas/delivery-target.js"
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

// Reserve review space only for the current evidence requirements.
export function reviewPolicy({ delivery, priorTaskProgress, targets }: Pick<Turn, "delivery" | "priorTaskProgress" | "targets">) {
    const mandatory = !!(delivery?.review || delivery?.allOrNothing || priorTaskProgress)
    return {
        mandatory,
        reserve: mandatory,
        checkEvidence: (delivery?.requirements.length ?? 0) > 1 || (targets?.length ?? 0) > 1,
    }
}

export function expectedItems(turn: Turn, delivery: Delivery, facts: Facts): Expected[] {
    return tasksOf(turn, delivery).map(({ requirement, id: taskId }) => {
        const targets = turn.targets?.filter(target => target.taskId === taskId) ?? []
        const kinds = new Set(targets.map(t => t.kind))
        const kind = kinds.size === 1 ? targets[0]?.kind : undefined
        const base = { taskId, requirement, kind }
        if (!targets.length) return { ...base, possibleRefs: [], issue: "review_ambiguous" as const }
        const matched = targets.map(t => {
            // Only the server can know the new ID assigned by a copy action.
            if (t.kind === "copy" && t.sourceId === t.componentId) {
                const copies = [...facts.values()].filter(f => f.kind === "copy" && f.sourceId === t.sourceId)
                if (copies.length === 1) return matchTarget({ ...t, componentId: copies[0]!.componentId }, facts)
            }
            return matchTarget(t, facts)
        })
        const issue = matched.find(m => m.issue)?.issue
        const possibleRefs = [...new Set(matched.flatMap(m => m.refs))]
        // Aliases and optional control properties may describe the same control.
        // Count verified bindings, not the number of submitted target objects.
        const controls = targets.filter(t => t.kind === "control").length
        if (!issue && possibleRefs.filter(r => facts.get(r)?.kind === "control").length < controls)
            return { ...base, possibleRefs, issue: "review_incomplete" as const }
        return { ...base, possibleRefs, ...(issue && { issue }) }
    })
}

export function pendingItem(turn: Turn, { taskId: id, requirement }: Expected, expected: Expected[]): Item {
    const existing = turn.taskProgress?.items.find(p => p.id === id) ?? turn.priorTaskProgress?.items.find(p => p.id === id)
    const deps = existing?.dependsOn?.filter(dep => expected.some(e => e.taskId === dep))
    return { id, requirement, status: "in_progress", ...(deps?.length && { dependsOn: deps }) }
}

// Only the model’s explicit bindings can be verified locally. Preserve reported gaps
// and require the same concrete facts as a model-supplied review.
export function verifiedItems(turn: Turn, expected: Expected[], facts: Facts) {
    const items = new Map<string, Item>()
    for (const target of expected) {
        const id = target.taskId
        const report = turn.taskProgress?.items.find(item => item.id === id)
        if (report && report.status !== "completed") {
            items.set(id, { ...report, requirement: target.requirement })
            continue
        }
        const item = checkItem({ taskId: id, status: "completed", refs: target.possibleRefs }, target, facts)
        if ("issue" in item) continue
        if (report && (report.componentIds?.some(id => !item.componentIds?.includes(id)) ||
            item.componentIds?.some(id => !report.componentIds?.includes(id)))) continue
        items.set(id, item)
    }
    return items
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
