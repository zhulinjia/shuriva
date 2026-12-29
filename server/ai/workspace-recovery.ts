import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import { privateDecision } from "./turn-privacy.js"
import { reviewPolicy } from "./delivery-checklist.js"
import type { Call, Progress, Turn } from "./turn-state.js"
import type { Feedback } from "./validation-feedback.js"

export type WorkspaceRecovery = { validation: Feedback[] }

// First stalled workspace attempt gets one warning within the existing budget.
// Neither the tool catalog nor authorization changes as a result.
export function beginWorkspaceRecovery(turn: Turn, progress: Progress, step: Call, validation: Feedback[]) {
    const { budget, tools } = turn
    if (step.tool !== "propose_workspace" || turn.recovery || turn.checkpoint || privateDecision(turn) ||
        !tools.remainingCalls || !tools.tools.propose_workspace || !budget.canCorrect || !budget.correct()) return false
    turn.recovery = { validation }
    progress.proposals.clear()
    turn.failures.consumeCorrection()
    turn.options.record?.({ kind: "decision", reason: "split", tool: "propose_workspace",
        stage: validation[0]?.stage, issue: validation[0]?.code })
    return true
}

// Phase is advice for spending the remaining requests, never a required step.
export function recoveryContext(turn: Turn, validation: Feedback[]) {
    if (!turn.recovery || turn.checkpoint || privateDecision(turn)) return
    const nearLimit = turn.budget.remainingRequests <= (reviewPolicy(turn).reserve ? 2 : 1) ||
        turn.tools.remainingCalls <= 1
    const phase = nearLimit || turn.taskProgress ? "deliver" : "plan"
    const original = turn.recovery.validation.map(({ allowedProperties: _properties, unknownCount: _count, ...issue }) => issue)
    return {
        originalValidation: original,
        ...(!validation.length && { validation: original }),
        recovery: { phase, instruction: "方案反复校验失败。按真实错误换方案、直接修正、补查或调整分组。阶段仅供参考。保留必要条件和已核实进度。没有新依据时请勿重复原提案。" +
            (nearLimit ? "剩余额度有限，请优先提交已验证的成果。" : "") +
            "没有可交付的独立成果时用 explanation 说明原因和下一步。" },
    }
}

// Task order is presentational. An update cannot silently drop items, skip
// work or revive a paused or cancelled requirement.
export function recoveryReportIssues(turn: Turn, report?: TaskProgress): Feedback[] {
    if (!report || !turn.taskProgress) return []
    const items = new Map(report.items.map(item => [item.id, item.status]))
    const lost = turn.taskProgress.items.some(({ id, status }) => {
        const next = items.get(id)
        return !next || next !== status && (next === "skipped" || status === "skipped" || status === "paused" || status === "cancelled")
    })
    return lost ? [{ code: "invalid_input", path: ["taskProgress", "items"],
        reason: "保留已登记事项及其 ID 和用户要求，不得擅自跳过、恢复或删除事项。可调整顺序或补充工作。" }] : []
}
