import { locateStatisticEffects, workspaceGoal } from "./delivery-goal.js"
import { sameEffectInputs } from "./delivery-effects.js"
import { taskReportSchema, type TaskProgress } from "../../shared/schemas/task-progress.js"
import type { CandidateBlock } from "./candidate-validation.js"
import { checkReview, expectedItems, pendingItem, reviewPolicy, verifiedItems, type Expected, type ReviewIssueDetail } from "./delivery-checklist.js"
import { deliveryFacts, type DeliveryFact } from "./delivery-facts.js"
import { privateDecision } from "./turn-privacy.js"
import { reviewFor } from "./schemas/delivery.js"
import { needsLayoutFieldReview, recordProgress, stageCandidate } from "./task-delivery.js"
import { nextStep } from "./turn-planning.js"
import { checkDelivery, optionalSummaryFailed } from "./turn-recovery.js"
import type { Turn, Call } from "./turn-state.js"
import { aiFailure } from "./failure.js"
import { REVIEW_SYSTEM_PROMPT } from "./prompt.js"

type Item = TaskProgress["items"][number]
type Correction = ReviewIssueDetail & { taskId: string }

// Only the associated component and query are relevant to an explicit field target.
function reviewContext(all: DeliveryFact[], selected: DeliveryFact[], matching: ReadonlySet<string>) {
    const components = new Set(selected.map(f => f.componentId))
    return all.filter(f => matching.has(f.ref) || components.has(f.componentId) && (f.kind === "component" || f.kind === "query"))
}

// One review per accepted candidate. The second request, if needed, has no
// access to unaffected tasks or data tools and cannot replace accepted items.
export async function reviewDraft(turn: Turn, draft: CandidateBlock, proposal?: { step: Call; ref: string }) {
    const { delivery, budget, candidates } = turn
    if (!delivery || !workspaceGoal(turn) || turn.reviewedDraft === draft) return
    if (draft.mode !== delivery.goal) throw aiFailure("ai_invalid_reference")
    const firstCandidate = !turn.reviewedDraft
    turn.reviewedDraft = draft
    turn.reviewedEffects = undefined
    const policy = reviewPolicy(turn)
    const review = policy.mandatory || needsLayoutFieldReview(turn, draft)
    // An unambiguous change is a candidate for review, never a claim that
    // the user asked for it. The reviewer sees the original instruction.
    const checkEdit = delivery.goal === "edit" && !turn.privateContext
    const structural = turn.targets?.some(t => !t.check)
    const canCheckStats = !turn.privateContext && delivery.requirements.length === 1 &&
        draft.document.components.some(c => c.type === "count" || c.type === "metric" || c.type === "chart")
    if (!review && !policy.checkEvidence && !checkEdit && !structural && !canCheckStats) return
    await checkDelivery(turn)
    if (checkEdit && !review && !policy.checkEvidence && !turn.targets?.length && sameEffectInputs(candidates.reviewBaseline(), draft.document)) return
    const checks = new Map<string, string>()
    const facts = deliveryFacts(turn, draft, turn.targets, checks)
    const stats = canCheckStats && locateStatisticEffects(turn, delivery, facts)
    if (stats === "capacity") {
        if (proposal && !turn.checkpoint) return { mismatch: "单项需要核实的成果超出容量，请按原要求分批交付或说明尚未完成的部分。" }
        turn.singleEffectReview = draft
        const expected = expectedItems(turn, delivery, facts)
        recordProgress(turn, { items: expected.map(t => pendingItem(turn, t, expected)), interrupted: true }, "review")
        return
    }
    if (!review && !stats && !turn.targets?.length && !policy.checkEvidence) return
    const all = expectedItems(turn, delivery, facts)
    const proven = all.every(item => !item.issue && item.possibleRefs.length)
    if (!review && proven && !policy.checkEvidence && !stats) return
    // One outcome can require several independent facts. Its delivery rule
    // must be identical whether the model named none, some, or all of them.
    const singleEffect = delivery.requirements.length === 1 && (stats || !review && checkEdit)
    turn.singleEffectReview = singleEffect ? draft : undefined

    const canCorrect = firstCandidate && proposal && budget.canCorrect && !turn.checkpoint && !turn.privateContext && !turn.modelInterruption
    if (canCorrect && !review && !proven && structural && !policy.checkEvidence && !stats) {
        return { mismatch: "草稿未包含声明的实际目标，请核对组件、字段、控件及其绑定。核验结果 " + all.find(item => item.issue)?.issue }
    }
    // Restoration can replace the draft document in place. Keep only the
    // referenced effects and local comparison keys outside the persisted proof.
    turn.reviewedEffects = all.flatMap(item => item.possibleRefs.map(ref => facts.get(ref)!))
        .filter(f => f.kind === "column" || f.effect).map(fact => ({ fact, local: checks.get(fact.ref) }))
    const reviewRevision = turn.reviewRevision = (turn.reviewRevision ?? 0) + 1
    const semantic = review || !!stats
    const { reviewed, revise } = semantic
        ? await requestReview(turn, draft, all, facts, { reviewRevision })
        : { reviewed: reportOf(turn, all, verifiedItems(turn, all, facts)), revise: new Set<string>() }
    recordProgress(turn, reviewed, "review")
    if (!revise.size || reviewed.interrupted) return
    if (turn.review || proposal?.step.tool !== "propose_workspace" || candidates.accepted !== draft ||
        !turn.tools.remainingCalls || budget.remainingRequests < 2 || !budget.canCorrect || !budget.correct()) {
        reviewed.interrupted = true
        return
    }
    stageCandidate(turn, proposal.ref, proposal.step.args)
    turn.review = { instruction: reviewed.items.filter(i => revise.has(i.id)).map(({ id, reason, suggestion }) => ({ id, reason, suggestion })) }
    turn.options.record?.({ kind: "decision", reason: "correction", tool: "review_delivery", issue: "review_incomplete" })
    return "revise"
}

function reportOf(turn: Turn, all: Expected[], accepted: Map<string, Item>): TaskProgress {
    const items = all.map(t => ({ ...pendingItem(turn, t, all), ...accepted.get(t.taskId) }))
    const report = taskReportSchema.safeParse({ items })
    if (report.success) return { ...report.data, ...(accepted.size < all.length && { interrupted: true }) }
    return { items: all.map(t => pendingItem(turn, t, all)), interrupted: true }
}

async function requestReview(turn: Turn, draft: CandidateBlock, all: Expected[], facts: Map<string, DeliveryFact>,
    options: { reviewRevision: number }) {
    const { reviewRevision } = options
    const { budget, candidates } = turn
    const delivery = turn.delivery!
    const accepted = new Map<string, Item>()
    let correction: Correction[] = []
    const revise = new Set<string>()
    const isolated = turn.privateContext
    const privateBlock = privateDecision(turn) ||
        isolated && !candidates.canReview(draft.document, turn.context.instruction, all)
    turn.privateReviewBlocked = privateBlock && !turn.modelInterruption ? true : undefined
    const restricted = turn.modelInterruption || privateBlock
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
            const reviewRequest = {
                purpose: "review_delivery", reviewRevision, ...(!isolated && { instruction: turn.context.instruction }),
                expected, mode: draft.mode,
            }
            const prompt = {
                ...reviewRequest, facts: available,
                ...(pass ? { correction } : { delivery, proposed: turn.taskProgress,
                    previousRequirements: prior?.length && Buffer.byteLength(JSON.stringify(prior)) <= budget.planBytes / 4
                        ? prior : undefined }),
            }
            // A shared query can fan out to thousands of visible columns.
            // Keep every eligible proof. Only the wire view loses unrelated
            // context, never the authoritative facts used by checkReview.
            const room = Math.min(budget.planBytes, budget.remainingInputBytes)
            const large = (body: object) => Buffer.byteLength(JSON.stringify(body)) > room * 0.8
            const minimum = { ...reviewRequest, facts: available.filter(f => matching.has(f.ref)), allOrNothing: delivery.allOrNothing,
                ...(pass && { correction }) }
            let body: object = isolated ? minimum : prompt
            // Explicit field targets already identify the proof. Keep the
            // component and query context, not every sibling field per copy.
            const fieldsOnly = expected.every(item => !item.issue && item.possibleRefs.length &&
                item.possibleRefs.every(ref => facts.get(ref)?.field))
            if (!isolated && !pass && (fieldsOnly || large(prompt))) {
                prompt.facts = reviewContext(available, minimum.facts, matching)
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
        if (!optionalSummaryFailed(error, turn)) throw error
        await checkDelivery(turn)
    }
    // Successful responses were rechecked before consuming them. The caller
    // still performs its final delivery check, including after a revision.
    turn.check()
    return { reviewed: reportOf(turn, all, accepted), revise }
}

export function assertDraftGoal(turn: Turn) {
    if (turn.delivery && turn.candidates.accepted && turn.candidates.accepted.mode !== turn.delivery.goal) {
        throw aiFailure("ai_invalid_reference")
    }
}
