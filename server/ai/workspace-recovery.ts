import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import { deliveryContext } from "./delivery-goal.js"
import { reviewPolicy } from "./delivery-checklist.js"
import { aiFailure } from "./failure.js"
import { submittedQuery } from "./proposal-store.js"
import { attemptKey } from "./turn-progress.js"
import type { Call, Progress, Turn } from "./turn-state.js"
import type { Feedback } from "./validation-feedback.js"

export type WorkspaceRecovery = {
    phase: "plan" | "deliver"
    validation: Feedback[]
    rejected: string
    corrected?: true
}

// Different SQL can be real progress even at the same location. Changed titles,
// summaries and task reports alone cannot fix a binding or a rejected query.
export function beginWorkspaceRecovery(turn: Turn, progress: Progress, step: Call, validation: Feedback[], evidence: unknown, stalled: boolean) {
    const { budget, tools } = turn
    if (step.tool !== "propose_workspace" || turn.recovery || turn.checkpoint || turn.privateContext || turn.privateTask ||
        turn.inspections?.active || !tools.remainingCalls || !budget.canCorrect ||
        !tools.tools.propose_workspace || !tools.tools.update_task_progress) return false

    const key = attemptKey([step.args.mode, validation, validation.map(issue => submittedQuery(step.args, issue.path)), evidence])
    if (!budget.progress.proposalStalled(key) && !stalled) return false

    if (!budget.correct()) return false
    turn.recovery = {
        phase: "plan",
        validation, rejected: attemptKey(step.args.candidate),
    }
    progress.proposals.clear()
    turn.failures.consumeCorrection()
    turn.options.record?.({ kind: "decision", reason: "split", tool: "propose_workspace",
        stage: validation[0]?.stage, issue: validation[0]?.code })
    return true
}

const policy = "工作台提案反复校验失败。停止修补原提案。根据用户原话和已核实资料自行判断需求、依赖和必要条件。" +
    "不能放宽必要过滤、授权或业务口径。用户要求整体交付或没有独立可用内容时，用 explanation 说明原因和下一步，必要时追问。"
const plan = "只用 update_task_progress 分项列出完整清单。可独立交付的标 in_progress，受阻项说明原因和下一步。尚无草稿，不能标记已完成、引用组件或自行跳过。"
const deliver = "用 propose_workspace 提交一份可以独立使用的完整草稿。结合 validation 和原始错误 originalValidation 核对绑定，不重复失败方案。保留能运行的内容，暂缓无法落实的可选部分。" +
    "必须附 taskProgress，保持本次清单的事项 id 和顺序。实际完成项用 completed 并引用组件，未实现项附原因和指引。不要设置 checkpoint 或 followUp。"

export function recoveryStep(turn: Turn, progress: Progress, recovery: WorkspaceRecovery) {
    // Skip a separate plan when it would consume the draft or its required review.
    const review = reviewPolicy(turn).reserveRecovery
    const allowRecall = turn.budget.remainingRequests > (review ? 2 : 1) && turn.tools.remainingCalls > 1
    if (recovery.phase === "plan" && !allowRecall) {
        recovery.phase = "deliver"
        turn.failures.consumeCorrection()
    }
    const { phase, validation } = recovery
    const tool = phase === "plan" ? "update_task_progress" : "propose_workspace"
    const available = turn.tools.forStep(progress.editPlan)
    if (!available[tool] || !turn.tools.remainingCalls) turn.budget.stop("tools")
    return {
        allowRecall,
        tools: { [tool]: available[tool] },
        prompt: {
            ...turn.context, ...deliveryContext(turn), ...(progress.editPlan && { editPlan: progress.editPlan }),
            ...(turn.candidates.remainingPlan && { remainingOperationsOnly: true }),
            results: progress.results.observations(),
            ...(turn.taskProgress && { taskProgress: turn.taskProgress }),
            validation: turn.failures.validation ?? validation,
            ...(turn.failures.validation && { originalValidation: validation }),
            recovery: { phase, instruction: policy + (phase === "plan" ? plan : deliver) },
        },
    }
}

// Limit the whole recovery to one correction. It may never restart itself,
// increase the original budget or grant another kind of operation.
export function correctRecovery(turn: Turn, validation: Feedback[]) {
    const recovery = turn.recovery!
    if (recovery.corrected || validation[0]?.code === "unavailable_tool") throw aiFailure("ai_no_progress")
    if (!turn.budget.correct()) turn.budget.stop(turn.budget.stopped ?? "repairs")
    recovery.corrected = true
    turn.failures.correctRecovery(validation)
    turn.options.record?.({ kind: "decision", reason: "correction", issue: validation[0]?.code,
        ...(validation[0]?.batch && { batch: validation[0].batch, stage: "contract" as const }) })
}

export function recoveryReportIssues(turn: Turn, report?: TaskProgress, draft = true): Feedback[] {
    const planned = turn.taskProgress?.items
    const items = report?.items
    const incomplete = draft && (!items?.some(item => item.status === "completed") ||
        items.some(item => item.status === "pending" || item.status === "in_progress"))
    const changed = planned && (planned.length !== items?.length || planned.some((item, index) => item.id !== items[index]?.id ||
        (item.status === "skipped") !== (items[index]?.status === "skipped")))
    if (incomplete || changed) {
        return [{ code: "invalid_input", path: ["taskProgress", "items"],
            reason: "按原清单 id 和顺序填报全部事项。实际完成项引用组件，未完成用 needs_input、blocked 或 alternative 说明原因和下一步。" }]
    }
    return []
}
