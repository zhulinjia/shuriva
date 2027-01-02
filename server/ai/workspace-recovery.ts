import { modelToolSchema, traceIssueSchema } from "../../shared/schemas/assistant-trace.js"
import { privateDecision } from "./turn-privacy.js"
import { isSqlTool } from "./tools/propose-sql.js"
import type { Call, Turn } from "./turn-state.js"
import { withoutBinding, type Feedback } from "./validation-feedback.js"

export type WorkspaceRecovery = { validation: Feedback[] }

// Only an already available action can get another decision. Never reset a
// counter, replay an operation, or add a tool as part of recovery.
function allowRecovery(turn: Turn, tool: string, issue?: Feedback) {
    const { budget, tools } = turn
    if (turn.checkpoint || turn.candidates.accepted || privateDecision(turn) || !tools.remainingCalls ||
        !budget.remainingInputBytes || budget.remainingOutputTokens === 0 || !budget.canCorrect || !budget.correct()) return false
    turn.options.record?.({ kind: "decision", reason: "retry", tool: modelToolSchema.parse(tool),
        ...(issue && { stage: issue.stage, issue: traceIssueSchema.safeParse(issue.code).data }) })
    return true
}

export function continueLookup(turn: Turn, advanced: boolean, tool?: string) {
    const { progress } = turn.budget
    return progress.read(advanced, tool) || !!tool && progress.atReadLimit && allowRecovery(turn, tool)
}

export function beginProposalRecovery(turn: Turn, step: Call, validation: Feedback[]) {
    const { tool } = step
    if (!turn.budget.progress.atFailureLimit) return false
    // SQL repairs keep the existing revision, binding evidence and operation
    // restrictions. A failed auxiliary check must not replace the main draft.
    if (isSqlTool(tool)) return allowRecovery(turn, tool, validation[0])
    if (tool !== "propose_workspace" || turn.recovery || !turn.tools.tools.propose_workspace ||
        !allowRecovery(turn, tool, validation[0])) return false
    turn.recovery = { validation }
    return true
}

// A lookup or SQL warning follows the current obstacle. Only a rejected
// workspace needs a separate record across a revised task breakdown.
export function recoveryContext(turn: Turn, validation: Feedback[]) {
    if (turn.checkpoint || privateDecision(turn)) return
    const { budget } = turn
    const { progress } = budget
    const lookup = progress.atReadLimit && progress.repeatedRead
    const failed = validation[0]?.tool
    const sql = progress.repeatedFailure && failed && isSqlTool(failed) ? failed : undefined
    if (!lookup && !sql && !turn.recovery) return
    const original = turn.recovery?.validation.map(({ allowedProperties: _properties, unknownCount: _count, ...issue }) =>
        turn.privateContext ? withoutBinding(issue) : issue)
    const nearLimit = budget.shouldDeliver() || turn.tools.remainingCalls <= 1
    const reason = lookup ? "连续查阅未增加有效依据。可利用已核实资料、整理要点或补查具体缺口。"
        : sql ? "查询相关校验重复失败。对照 validation 的位置和原因修正提案，或按需核对字段、关联和方言。可改用其他可行查询或直接提交修正后的方案，预检本身不交付结果。"
        : "工作台方案曾反复校验失败。按实际问题修正、补查、调整分组或换方案。"
    return {
        ...(original && { originalValidation: original, ...(!validation.length && { validation: original }) }),
        recovery: { tool: lookup || sql || "propose_workspace", cause: lookup ? "repeat_read" : "same_failure",
            ...(nearLimit && { nearLimit: true }),
            instruction: reason + "保留用户约束和已核实进度。自主选择可用操作，不原样重复。无可行路径时用 explanation 如实说明。" },
    }
}
