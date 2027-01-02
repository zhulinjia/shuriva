import { repairGuidance } from "./proposal-guidance.js"
import { proposalFeedback } from "./proposal-view.js"
import { privateDecision } from "./turn-privacy.js"
import { withoutBinding } from "./validation-feedback.js"
import type { Progress, Turn } from "./turn-state.js"

// Project diagnostics for one decision. Only this view consumes a one-step
// inspection. Neither a lookup nor a rejected envelope replaces the candidate.
export function decisionFeedback(turn: Turn, progress: Progress, canRepair: boolean) {
    const { candidates, budget, tools } = turn
    const { proposals, results } = progress
    const repair = proposals.active
    const publicStep = !turn.privateContext && !privateDecision(turn) && !candidates.accepted
    const inspection = publicStep && repair && progress.inspection?.revision === repair.revision ? progress.inspection : undefined
    const workspaceCheck = publicStep && progress.workspaceCheck
    progress.workspaceCheck = undefined
    progress.inspection = undefined
    const validation = [...new Set([...(turn.failures.validation ?? []), ...(repair?.validation ?? [])])].map(issue => {
        const { allowedProperties, unknownCount, ...feedback } = issue
        if (!publicStep) return withoutBinding(feedback)
        if (repair?.original.tool !== "propose_workspace" || !repair.validation.includes(issue)) return feedback
        return { ...feedback, ...(unknownCount && { unknownCount }), ...(allowedProperties && { allowedProperties }),
            ...proposalFeedback(repair.original.args, issue) }
    })
    const suggestedRepair = publicStep && canRepair && !turn.failures.validation?.length ? proposals.reviewObjects() : undefined
    const correctionMemory = publicStep ? progress.corrections.context(budget.planBytes / 8) : undefined
    const feedback = {
        ...proposals.context(tools.remainingCalls > 0, publicStep),
        ...(correctionMemory && { correctionMemory }),
        ...(correctionMemory?.some(item => item.delta) && {
            diagnosticChanges: "delta.areas 是修改区域。stillReported 仍出现，newlyReported 本次新增，returned 再次出现，notReported 仅表示本次未报。校验可能提前停止，不能据此推断修复成功或错误成因。",
        }),
        ...(publicStep && results.focus && { focusRefs: results.focus }),
        ...(publicStep && repair?.difference && { proposalDiff: repair.difference.summary }),
        ...(publicStep && repair && canRepair && repairGuidance(repair)),
        ...(publicStep && canRepair && repair?.layout?.edits && { layoutEdits: repair.layout.edits }),
        ...(inspection && { proposalInspection: inspection }),
        ...(workspaceCheck && { workspaceCheck }),
        ...(suggestedRepair && { suggestedRepair,
            correction: "若保留已声明属性足以表达需求，可用 repair_proposal 提交 suggestedRepair。也可补查资料、完整重提或换方案。所有提案都会重新校验。" }),
        ...(validation.length && { validation }),
    }
    return { feedback, inspection, validation }
}
