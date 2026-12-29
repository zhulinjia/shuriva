import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { aiFailure } from "./failure.js"
import { applyPlan } from "./turn-planning.js"
import { SqlChecks } from "./turn-proposals.js"
import { isReadTool, TurnReads } from "./turn-reads.js"
import { checkDelivery, recoverCheckpoint, recoverTurn } from "./turn-recovery.js"
import { TurnResults } from "./turn-results.js"
import type { Progress, Turn } from "./turn-state.js"
import { decide, deliverDraft } from "./turn-decision.js"
import { retryEffect } from "./turn-repair.js"
import { ProposalStore } from "./proposal-store.js"
import { runTool } from "./turn-execution.js"
import { reviewDraft } from "./delivery-review.js"
import { replanDelivery, restoreCheckpointTargets } from "./delivery-goal.js"
import { explainFailure } from "./turn-explanation.js"
import { protectContext } from "./turn-privacy.js"

export async function runTurn(turn: Turn): Promise<AssistantBlock[]> {
    const results = new TurnResults()
    let blocks: AssistantBlock[]
    try {
        blocks = await executeTurn(turn, results)
    } catch (error) {
        blocks = await recoverTurn(turn, error)
    }
    const draft = blocks.find(block => block.kind === "draft")
    if (draft) {
        restoreCheckpointTargets(turn, draft)
        await reviewDraft(turn, draft)
    } else {
        blocks = await explainFailure(turn, results, blocks)
    }
    if (turn.usage.repair === "attempted" && blocks.some(block => block.kind === "draft" || block.kind === "sql")) {
        turn.usage.repair = "accepted"
    }
    return blocks
}

async function executeTurn(turn: Turn, results: TurnResults): Promise<AssistantBlock[]> {
    const { scope, check, budget, options: { onStage } } = turn
    const sources = scope.scopeSummary()
    const onlySource = sources.length === 1 ? sources[0]?.id : undefined
    let sequence = 0
    const progress: Progress = {
        proposals: new ProposalStore(), reads: new TurnReads(), results, onlySource, pending: [], sql: new SqlChecks(),
    }
    for (;;) {
        const index = ++sequence
        check()
        // A grouped draft or a revision still needs independent review.
        // A lookup or failed correction can use the penultimate decision.
        if (turn.checkpoint && (turn.checkpoint.stage || turn.review) && !turn.candidates.accepted && !progress.pending.length &&
            (budget.remainingRequests <= Number(!!(turn.review || turn.delivery?.review || turn.delivery?.allOrNothing)) || !turn.tools.remainingCalls)) return recoverCheckpoint(turn)
        onStage?.("model")
        const step = await decide(turn, progress)
        if (!step) continue
        if (Array.isArray(step)) return step
        turn.failures.acceptDecision(step.tool, progress)
        if (step.tool === "plan_workspace" || step.tool === "plan_transform") {
            const result = await applyPlan(turn, progress, step)
            if ("blocks" in result) {
                const draft = result.blocks.find(block => block.kind === "draft")
                if (draft && draft === turn.candidates.accepted) {
                    const reviewed = await reviewDraft(turn, draft, { step, ref: "r" + index })
                    if (reviewed && reviewed !== "revise") {
                        retryEffect(turn, progress, step, reviewed.mismatch)
                        continue
                    }
                }
                return result.blocks
            }
            if ("invalidPlan" in result) {
                progress.invalidPlan = result.invalidPlan
                continue
            }
            // A plan with no concrete operation must not keep renewing the decision loop.
            if (!result.pending.length && !budget.attempt("plan_workspace", result.editPlan,
                [progress.reads.dependencies(step), turn.checkpoint?.ref])) {
                turn.failures.rejectPlan([{ tool: "plan_workspace", code: "missing_edit", path: ["actions"],
                    reason: "相同计划未产生实际操作，请提交可执行提案或说明未解决的原因。" }])
                throw aiFailure("ai_no_progress")
            }
            progress.invalidPlan = undefined
            turn.failures.resolveProposal()
            progress.proposals.clear()
            progress.editPlan = result.editPlan
            turn.preflight = undefined
            progress.pending = result.pending
            continue
        }
        if (step.tool === "replan") {
            await checkDelivery(turn)
            const active = progress.proposals.active
            if (!budget.attempt("replan", "restart", [active?.original, progress.editPlan])) throw aiFailure("ai_no_progress")
            turn.options.record?.({ kind: "decision", reason: "retry" })
            if (turn.privateTask) protectContext(turn)
            turn.privateTask = undefined
            turn.preflight = undefined
            replanDelivery(turn)
            turn.candidates.restart()
            progress.reads.resumePlanning()
            progress.sql.replan()
            progress.editPlan = undefined
            progress.invalidPlan = undefined
            progress.pending = []
            turn.failures.replan(progress)
            progress.proposals.replan()
            continue
        }
        if (!isReadTool(step.tool)) {
            turn.failures.consumeCorrection()
            progress.invalidPlan = undefined
        }
        const blocks = await runTool(turn, progress, index, step)
        if (blocks) return blocks
        if (turn.candidates.accepted && !budget.remainingRequests) return deliverDraft(turn)
        if (turn.checkpoint && !budget.remainingRequests) return recoverCheckpoint(turn)
    }
}
