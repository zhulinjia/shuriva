import { taskReportSchema, type TaskProgress } from "../../shared/schemas/task-progress.js"
import type { CandidateBlock } from "./candidate-validation.js"
import { checkReview, expectedItems, pendingItem, reviewPolicy, type Expected, type ReviewIssueDetail } from "./delivery-checklist.js"
import { deliveryFacts } from "./delivery-facts.js"
import { workspaceGoal } from "./delivery-goal.js"
import { reviewFor } from "./schemas/delivery.js"
import { needsLayoutFieldReview, recordProgress, stageCandidate } from "./task-delivery.js"
import { nextStep } from "./turn-planning.js"
import { checkDelivery, optionalSummaryFailed } from "./turn-recovery.js"
import type { Turn, Call } from "./turn-state.js"
import { aiFailure } from "./failure.js"
import { REVIEW_SYSTEM_PROMPT } from "./prompt.js"

type Item = TaskProgress["items"][number]
type Correction = ReviewIssueDetail & { taskId: string }

// One review per accepted candidate. The second request, if needed, has no
// access to unaffected tasks or data tools and cannot replace accepted items.
export async function reviewDraft(turn: Turn, draft: CandidateBlock, proposal?: { step: Call; ref: string }) {
    const { delivery, budget, candidates } = turn
    if (!delivery || !workspaceGoal(turn) || turn.reviewedDraft === draft) return
    if (draft.mode !== delivery.goal) throw aiFailure("ai_invalid_reference")
    turn.reviewedDraft = draft
    turn.reviewedColumns = undefined
    const mappedEdit = proposal?.step.tool === "apply_field_dictionary"
    const policy = reviewPolicy(turn)
    const review = policy.mandatory || needsLayoutFieldReview(turn, draft)
    // An explicit display request may cease to match the current snapshot.
    // Keep the fast path only when its single target actually has evidence.
    if (!review && !policy.checkEvidence) return
    await checkDelivery(turn)
    const facts = deliveryFacts(turn, draft, turn.targets)
    const all = expectedItems(turn, delivery, facts)
    if (!review && all.every(item => !item.issue && item.possibleRefs.length)) return
    // Restoration can replace the draft document in place. Keep only the
    // referenced column facts for this review, outside the persisted proof.
    turn.reviewedColumns = all.flatMap(item => item.possibleRefs.map(ref => facts.get(ref)!)).filter(f => f.kind === "column")
    const accepted = new Map<string, Item>()
    const reviewRevision = turn.reviewRevision = (turn.reviewRevision ?? 0) + 1
    let correction: Correction[] = []
    const revise = new Set<string>()
    const restricted = !mappedEdit && (turn.privateContext || turn.privateTask || turn.inspections?.active)
    try {
        for (let pass = 0; !restricted && pass < 2 && budget.remainingRequests; pass++) {
            // The first pass follows the scope check above without intervening I/O.
            if (pass) await checkDelivery(turn)
            const expected = all.filter(t => !accepted.has(t.taskId))
            const matching = new Set(expected.flatMap(t => t.possibleRefs))
            const available = Array.from(facts.values()).filter(f => !pass || matching.has(f.ref))
            // The history window may only have positions. Include relevant
            // earlier wording if it differs, without re-expanding the whole list.
            const prior = turn.priorTaskProgress?.items.flatMap(({ id, requirement }) =>
                id && requirement && expected.some(t => t.taskId === id && t.requirement !== requirement)
                    ? [{ id, requirement }] : [])
            const review = {
                purpose: "review_delivery", reviewRevision, instruction: turn.context.instruction,
                expected, mode: draft.mode,
            }
            const prompt = {
                ...review, facts: available,
                ...(pass ? { correction } : { delivery, proposed: mappedEdit ? turn.publicTaskProgress : turn.taskProgress,
                    previousRequirements: prior?.length && Buffer.byteLength(JSON.stringify(prior)) <= budget.planBytes / 4
                        ? prior : undefined }),
            }
            // A shared query can fan out to thousands of visible columns.
            // Keep every eligible proof. Only the wire view loses unrelated
            // context, never the authoritative facts used by checkReview.
            const room = Math.min(budget.planBytes, budget.remainingInputBytes)
            const large = (body: object) => Buffer.byteLength(JSON.stringify(body)) > room * 0.8
            const minimum = { ...review, facts: available.filter(f => matching.has(f.ref)), allOrNothing: delivery.allOrNothing }
            let body: object = prompt
            if (!pass && large(prompt)) {
                const components = new Set(minimum.facts.map(f => f.componentId))
                prompt.facts = available.filter(f => matching.has(f.ref) ||
                    components.has(f.componentId) && (f.kind === "component" || f.kind === "query"))
                if (large(prompt)) body = minimum
            }
            const response = await nextStep(turn, body, undefined, {
                dedicated: true, systemPrompt: REVIEW_SYSTEM_PROMPT, observe() {},
                compactReview: !pass && body !== minimum ? minimum : undefined,
                tools: { review_delivery: { description: "核对本次 expected 中的成果，不能修改数据或授权。",
                    inputSchema: reviewFor(expected.length) } },
            })
            await checkDelivery(turn)
            correction = []
            function reject(target: Expected, error: ReviewIssueDetail) {
                correction.push({ taskId: target.taskId, ...error })
                turn.options.record?.({ kind: "decision", tool: "review_delivery", reason: "validation",
                    itemIndex: all.indexOf(target), expectedKind: target.kind, ...error })
            }
            const result = checkReview(response.kind === "call" && response.tool === "review_delivery" && response.args,
                expected, facts, accepted, reject)
            if (result.extra || result.countMismatch) turn.options.record?.({ kind: "decision", tool: "review_delivery",
                reason: "validation", issue: "review_count_mismatch" })
            if (result.decision === "revise") {
                for (const { taskId } of expected) {
                    const item = accepted.get(taskId)
                    if (item?.reason && item.suggestion) revise.add(taskId)
                }
            }
            if (!correction.length) break
        }
    } catch (error) {
        if (!optionalSummaryFailed(error)) throw error
        await checkDelivery(turn)
    }
    // Successful responses were rechecked before consuming them. The caller
    // still performs its final delivery check, including after a revision.
    turn.check()
    const items = all.map(t => ({ ...pendingItem(turn, t, all), ...accepted.get(t.taskId) }))
    const report = taskReportSchema.safeParse({ items })
    const reviewed: TaskProgress = report.success ? { ...report.data, ...(accepted.size < all.length && { interrupted: true as const }) } :
        { items: all.map(({ taskId, requirement }) => ({ id: taskId, requirement, status: "in_progress" })), interrupted: true }
    recordProgress(turn, reviewed, mappedEdit ? "mapping" : "review")
    if (!revise.size || reviewed.interrupted) return
    if (turn.recovery || turn.review || proposal?.step.tool !== "propose_workspace" || candidates.accepted !== draft ||
        !turn.tools.remainingCalls || budget.remainingRequests < 2 || !budget.canCorrect || !budget.correct()) {
        reviewed.interrupted = true
        return
    }
    stageCandidate(turn, proposal.ref, proposal.step.args)
    turn.review = { instruction: items.filter(i => revise.has(i.id)).map(({ id, reason, suggestion }) => ({ id, reason, suggestion })) }
    turn.options.record?.({ kind: "decision", reason: "correction", tool: "review_delivery", issue: "review_incomplete" })
    return "revise"
}

export function assertDraftGoal(turn: Turn) {
    if (turn.delivery && turn.candidates.accepted && turn.candidates.accepted.mode !== turn.delivery.goal) {
        throw aiFailure("ai_invalid_reference")
    }
}
