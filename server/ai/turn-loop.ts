import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { submitBoundEdit } from "./turn-planning.js"
import { SqlChecks } from "./turn-proposals.js"
import { isReadTool, TurnReads } from "./turn-reads.js"
import { recoverCheckpoint, recoverTurn } from "./turn-recovery.js"
import { TurnResults } from "./turn-results.js"
import type { Progress, Turn } from "./turn-state.js"
import { decide, deliverDraft } from "./turn-decision.js"
import { ProposalStore } from "./proposal-store.js"
import { CorrectionMemory } from "./correction-memory.js"
import { runTool } from "./turn-execution.js"
import { recordDraftGoal } from "./delivery-goal.js"
import { explainFailure } from "./turn-explanation.js"

export async function runTurn(turn: Turn): Promise<AssistantBlock[]> {
    const results = new TurnResults()
    let blocks: AssistantBlock[]
    try {
        blocks = await executeTurn(turn, results)
    } catch (error) {
        blocks = await recoverTurn(turn, error)
    }
    const draft = blocks.find(block => block.kind === "draft")
    if (!draft) return explainFailure(turn, results, blocks)
    recordDraftGoal(turn, draft)
    turn.receipts.draftGenerated = true
    if (draft === turn.checkpoint?.draft) turn.pendingTransforms = turn.checkpoint.pendingTransforms
    return blocks
}

async function executeTurn(turn: Turn, results: TurnResults): Promise<AssistantBlock[]> {
    const { scope, check, budget, options: { onStage } } = turn
    const sources = scope.scopeSummary()
    const onlySource = sources.length === 1 ? sources[0]?.id : undefined
    let sequence = 0
    const progress: Progress = {
        proposals: new ProposalStore(), corrections: new CorrectionMemory(), reads: new TurnReads(), results, onlySource, pending: [], sql: new SqlChecks(),
    }
    for (;;) {
        const index = ++sequence
        check()
        if (turn.checkpoint?.stage && !turn.candidates.accepted && !progress.pending.length && !turn.tools.remainingCalls)
            return recoverCheckpoint(turn)
        onStage?.("model")
        const step = await decide(turn, progress)
        if (!step) continue
        if (Array.isArray(step)) return step
        turn.failures.acceptDecision(step.tool, progress)
        if (step.edits || step.tool === "plan_transform") {
            const started = performance.now()
            const journal = turn.options.journal
            const origin = journal?.call
            let result: Awaited<ReturnType<typeof submitBoundEdit>> | undefined
            try {
                result = await submitBoundEdit(turn, progress, step)
            } finally {
                if (journal && origin !== undefined) journal.resumeCall(origin)
                if (step.edits && (!result || !("operation" in result))) {
                    const draft = result && "blocks" in result && result.blocks.some(block => block.kind === "draft")
                    const unchanged = result && "unchanged" in result && result.unchanged
                    const receipt = draft || unchanged
                        ? { ok: true as const, data: { accepted: !!draft, mode: "edit", unchanged: !!unchanged } }
                        : { ok: false as const, code: "invalid_draft" as const, message: "未生成修改稿。" }
                    turn.tools.recordBoundEdit(step.args, started, receipt)
                    turn.options.journal?.tool(turn, step, receipt)
                }
            }
            if ("blocks" in result) return result.blocks
            if ("rejectedOperation" in result) progress.rejectedOperation = result.rejectedOperation
            else progress.pending.push(result.operation)
            continue
        }
        if (!isReadTool(step.tool)) {
            turn.failures.consumeCorrection()
            progress.rejectedOperation = undefined
        }
        // A single parallel dispatch owns a contiguous range of receipt IDs.
        if (progress.batchChecks?.[0] === step) sequence += progress.batchChecks.length - 1
        const blocks = await runTool(turn, progress, index, step)
        if (blocks) return blocks
        if (turn.candidates.accepted && !budget.remainingRequests) return deliverDraft(turn)
        if (turn.checkpoint && !budget.remainingRequests) return recoverCheckpoint(turn)
    }
}
