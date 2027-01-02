import { rootBindings } from "./binding-evidence.js"
import { taskUpdateSchema, type TaskProgress } from "../../shared/schemas/task-progress.js"
import type { CandidateBlock } from "./candidate-validation.js"
import type { Turn, Call, WorkspaceStage } from "./turn-state.js"
import type { Feedback } from "./validation-feedback.js"
import type { WorkspaceToolDefinition } from "./tools/types.js"

export type Checkpoint = {
    ref: string
    draft: CandidateBlock
    proposal: Call["args"]
    report?: TaskProgress
    pendingTransforms?: Turn["pendingTransforms"]
    stage?: WorkspaceStage
}

// Falling back to an older draft also restores its evidence, but cannot undo
// a later accepted pause or cancellation. Match the exact scoped task only.
function checkpointProgress(turn: Turn, saved?: TaskProgress): TaskProgress | undefined {
    const inactive = turn.taskProgress?.items.filter(i => i.status === "paused" || i.status === "cancelled")
    if (!inactive?.length) return saved
    const tasks = [...saved?.items ?? [], ...inactive.filter(item => !saved?.items.some(i => i.id === item.id))]
    const items = tasks.flatMap(({ id, requirement }) => {
        const original = saved?.items.find(i => i.id === id && i.requirement === requirement)
        const update = inactive.find(i => i.id === id && i.requirement === requirement)
        if (!update || update.status === original?.status) return original ? [original] : []
        const dependsOn = original?.dependsOn ?? (saved ? undefined : update.dependsOn?.filter(dep => tasks.some(t => t.id === dep)))
        return [{ id, requirement, status: update.status, ...(dependsOn?.length && { dependsOn }) }]
    })
    return items.length ? { items } : saved
}

// Only an explicit public progress update or a checked mapping review may
// replace the public snapshot. Draft and checkpoint reports remain local.
export function recordProgress(turn: Turn, report: TaskProgress | undefined,
    source: "update" | "draft" | "mapping" | "checkpoint" | "finish") {
    if (source === "checkpoint") report = checkpointProgress(turn, report)
    turn.taskProgress = report
    if (source === "checkpoint") markInterrupted(turn)
    if (source === "mapping" || source === "update" && !turn.privateContext && !turn.privateTask) {
        turn.publicTaskProgress = turn.taskProgress
    }
}

export function traceProgressIssue(turn: Turn, tool: "propose_workspace" | "finish_turn", problems: Feedback[]) {
    const first = problems[0]
    if (first && tool === "propose_workspace") turn.options.journal?.diagnostic(turn, "progress", problems, tool)
    if (!first || turn.privateContext || turn.privateTask) return
    const [, key, index] = first.path
    turn.options.record?.({ kind: "decision", tool, reason: "validation", stage: "contract",
        issue: first.code, issues: problems.length, ...(key === "items" && typeof index === "number" && { itemIndex: index }) })
}


export function withholdProgress(turn: Turn, report?: TaskProgress): TaskProgress | undefined {
    turn.publicTaskProgress = undefined
    return report && { ...report, interrupted: true }
}

export const updateTaskProgress = {
    name: "update_task_progress",
    inputSchema: taskUpdateSchema,
    description: "可选。记录当前待办、缺口和暂停项。不会提交、应用或保存草稿。",
    execute() { return { ok: true, data: { recorded: true } } },
} satisfies WorkspaceToolDefinition<"update_task_progress", typeof taskUpdateSchema, unknown>

export function stageCandidate(turn: Turn, ref: string, args: Call["args"], stage?: WorkspaceStage) {
    const draft = turn.candidates.accepted!
    // Save the model's own submitted input for further work. Never send a
    // hydrated workspace (including protected bindings) back to the model.
    const { taskProgress: _report, checkpoint: _checkpoint, followUp: _followUp, ...proposal } = args
    turn.checkpoint = { ref, draft, proposal, report: turn.taskProgress, pendingTransforms: turn.pendingTransforms, stage }
    turn.candidates.accepted = undefined
}

export function stagedContext(turn: Turn) {
    const staged = turn.checkpoint
    const progress = turn.taskProgress && { taskProgress: turn.taskProgress }
    if (!staged) return progress
    const { ref, proposal, draft } = staged
    if (!staged.stage) return { ...progress, checkpoint: { ref, proposal,
        next: "本轮暂存版本。可提交完整新提案，编辑相对于本轮起点。也可交付此版本。" } }
    const queryIds = proposal.mode === "create" ? rootBindings(draft.document).queries.map(q => q.id) : undefined
    return { ...progress, checkpoint: { ref, mode: proposal.mode, queryIds,
        next: "增量沿用当前分支，用 baseRef 引用此 ref。继续暂存填 continue=true。完整重提省略 baseRef 和 continue。" } }
}

export function markInterrupted(turn: Turn) {
    turn.taskProgress = { ...turn.taskProgress, items: turn.taskProgress?.items ?? [], interrupted: true }
}

export function deliveredProgress(turn: Turn): TaskProgress | undefined {
    const report = turn.taskProgress
    if (!report) return
    return { ...report, ...((turn.privateContext || turn.privateTask) && { privateContext: true }) }
}
