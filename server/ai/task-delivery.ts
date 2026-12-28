import { isDeepStrictEqual } from "node:util"
import { deliveryFacts, hasProof, matchesFact, proofOf } from "./delivery-facts.js"
import { expectedItems, pendingItem } from "./delivery-checklist.js"
import { tasksOf } from "./delivery-goal.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { isActiveTask, taskSubmissionSchema, type TaskProgress } from "../../shared/schemas/task-progress.js"
import type { CandidateBlock } from "./candidate-validation.js"
import type { Turn, Call, WorkspaceStage } from "./turn-state.js"
import type { Feedback } from "./validation-feedback.js"
import type { WorkspaceToolDefinition } from "./tools/types.js"

export type Checkpoint = {
    ref: string
    draft: CandidateBlock
    proposal: Call["args"]
    report?: TaskProgress
    targets?: Turn["targets"]
    stage?: WorkspaceStage
}

// Only an explicit public progress update or a checked mapping review may
// replace the public snapshot. Draft and checkpoint reports remain local.
export function recordProgress(turn: Turn, report: TaskProgress | undefined,
    source: "update" | "draft" | "review" | "mapping" | "checkpoint" | "finish") {
    if (source === "finish" && turn.reviewRevision && turn.reviewedDraft &&
        turn.reviewedDraft === (turn.candidates.accepted ?? turn.checkpoint?.draft)) return
    turn.taskProgress = source === "checkpoint" && report ? { ...report, interrupted: true } : report
    if (source === "mapping" || source === "update" && !turn.privateContext && !turn.privateTask) {
        turn.publicTaskProgress = turn.taskProgress
    }
}

// If delivery is withheld, neither the public snapshot nor references to
// uncommitted components can serve as proof of completion.
export function withholdProgress(turn: Turn, report?: TaskProgress): TaskProgress | undefined {
    turn.publicTaskProgress = undefined
    return report && { ...report, interrupted: true, items: report.items.map(item => {
        const { componentIds: _components, evidence: _proofs, ...task } = item
        return task.status === "completed" ? { ...task, status: "pending" as const } : task
    }) }
}

export const updateTaskProgress = {
    name: "update_task_progress",
    inputSchema: taskSubmissionSchema,
    description: "可选。复杂任务中记录整份最新清单，不会创建或保存工作台。可直接随工作台提案提交 taskProgress。仅已校验的组件可标记完成。",
    execute() { return { ok: true, data: { recorded: true } } },
} satisfies WorkspaceToolDefinition<"update_task_progress", typeof taskSubmissionSchema, unknown>

// A model submission cannot contain server-issued evidence. Compare all other
// fields exactly, then restore only evidence still visible in this dialogue.
function priorCompletion(turn: Turn, item: TaskProgress["items"][number]) {
    if (item.status !== "completed" || turn.context.taskProgressNeedsReview) return
    return turn.priorTaskProgress?.items.find(({ evidence: _evidence, ...prior }) => isDeepStrictEqual(prior, item))
}

const recordProofs = new Set(["rowEdit", "toolbarEdit", "toolbarInsert", "toolbarDelete", "insertButton", "insertForm",
    "cards", "list", "recordSections"])
const fieldProofs = new Set(["column", "dictionary", "color"])

// A component ID cannot distinguish visible layout fields from columns that
// only exist in the bound query. Require an actual field reference at delivery.
export function needsLayoutFieldReview(turn: Turn, draft: CandidateBlock) {
    if (!turn.delivery?.requirements.some(item => item.proof && fieldProofs.has(item.proof))) return false
    const visible = turn.candidates.reportTargets(draft)
    return draft.document.components.some(c => visible.has(c.id) && c.type === "table" &&
        (c.recordView?.kind === "cards" || c.recordView?.kind === "list"))
}

// Intent and business completion belong to the model. Check only the references
// against the currently visible candidate, never a different or rejected version.
export function reportIssues(turn: Turn, report?: TaskProgress, draft?: CandidateBlock, standalone = false): Feedback[] {
    if (!report) return []
    const ids = draft && turn.candidates.reportTargets(draft)
    const records = turn.delivery?.requirements.some(item => item.proof && recordProofs.has(item.proof)) &&
        new Map(tasksOf(turn, turn.delivery).map(item => [item.id, item.proof]))
    const facts = draft && (records || report.items.some(i => i.evidence?.length)) ? deliveryFacts(turn, draft, turn.targets) : new Map()
    return report.items.flatMap((item, index) => {
        // Single-step proposals, checkpoints and final replies can skip the model
        // review. Component existence alone never proves an entry or view.
        if (records && item.status === "completed") {
            const kind = records.get(item.id)
            const available = draft ? Array.from(facts.values()) : priorCompletion(turn, item)?.evidence
            if (!records.has(item.id) || report.items.length !== records.size ||
                kind && recordProofs.has(kind) && item.componentIds?.some(id => !available?.some(fact => fact.kind === kind && fact.componentId === id))) {
                return [{ code: "invalid_reference", path: [...(standalone ? [] : ["taskProgress"]), "items", index, "componentIds"],
                    reason: "请按本轮需求 ID 完整报告。完成项必须引用确实具有相应入口、视图或分组的组件，缺少时请说明限制。" }]
            }
        }
        if (draft && item.evidence?.some(proof => !hasProof(facts, proof))) {
            return [{ code: "invalid_reference", path: [...(standalone ? [] : ["taskProgress"]), "items", index, "evidence"],
                reason: "证据必须对应此次草稿中实际展示的入口、视图、分组、控件、列、查询、字典或颜色配置。" }]
        }
        if (!item.componentIds?.some(id => !ids?.has(id))) return []
        // Skipping a pending item needs no document edit. Only an unchanged,
        // still-authorized completion may carry over without a new draft.
        if (!draft && priorCompletion(turn, item)) return []
        return [{ code: "invalid_reference", path: [...(standalone ? [] : ["taskProgress"]), "items", index, "componentIds"],
            reason: !draft && turn.context.taskProgressNeedsReview
                ? "文档或可见范围有变化，不能沿用旧完成状态。尚未核实的事项请标为 pending，不要带组件引用。"
                : "只能引用本次通过校验的草稿中的组件 ID。未实现的事项请说明原因和下一步。" }]
    })
}

export function stageCandidate(turn: Turn, ref: string, args: Call["args"], stage?: WorkspaceStage) {
    const draft = turn.candidates.accepted!
    // Save the model's own submitted input for further work. Never send a
    // hydrated workspace (including protected bindings) back to the model.
    const { taskProgress: _report, checkpoint: _checkpoint, followUp: _followUp, ...proposal } = args
    turn.checkpoint = { ref, draft, proposal, report: turn.taskProgress, targets: turn.targets, stage }
    turn.candidates.accepted = undefined
}

export function stagedContext(turn: Turn) {
    const staged = turn.checkpoint
    if (staged?.stage) {
        const { groups, index } = staged.stage
        const { mode } = staged.proposal
        const queryIds = mode === "create" ? staged.draft.document.queries.map(q => q.id) : undefined
        return {
            ...(turn.taskProgress && { taskProgress: turn.taskProgress }),
            checkpoint: { ref: staged.ref, mode, remainingGroups: groups.slice(index + 1), queryIds,
                next: "按下一组提交增量，保留 mode，stage.from 引用此 ref，targets 仅列本组。完整重提须省略 stage 并提供全部目标。" },
        }
    }
    return {
        ...(turn.taskProgress && { taskProgress: turn.taskProgress }),
        ...(staged && { checkpoint: { ref: staged.ref, proposal: staged.proposal,
            next: "本轮暂存版本。基于它提交完整新提案，编辑操作仍相对于本轮起点。也可结束并交付此版本。" } }),
    }
}

// Restoration of protected bindings can change the effective workspace. Only
// the final, visible draft may back a completion, even on a shortcut or retry.
function finalReport(turn: Turn, draft: CandidateBlock, report: TaskProgress): TaskProgress {
    const delivery = turn.delivery!
    const facts = deliveryFacts(turn, draft, turn.targets)
    const expected = expectedItems(turn, delivery, facts)
    const reviewed = turn.reviewedColumns
    let interrupted = report.interrupted
    const items = expected.map((target, index) => {
        const item = report.items.find(i => i.id === target.taskId)
        const pending = pendingItem(turn, target, expected)
        if (item && item.status !== "completed") return { ...pending, ...item }
        const verified = target.possibleRefs.map(ref => facts.get(ref)!)
        if (item && !target.issue && verified.length && item.componentIds?.every(id => verified.some(f => f.componentId === id)) &&
            verified.every(f => item.componentIds?.includes(f.componentId)) &&
            (!reviewed || verified.every(f => f.kind !== "column" ||
                reviewed.some(prior => matchesFact(prior, f) && isDeepStrictEqual(prior.display, f.display)))) &&
            (!item.evidence ? !turn.reviewRevision : item.evidence.length === verified.length &&
                verified.every(f => item.evidence!.some(p => matchesFact(p, f))))) {
            return { ...item, requirement: target.requirement, evidence: verified.map(proofOf) }
        }
        if (item?.status === "completed") turn.options.record?.({ kind: "decision", tool: "review_delivery",
            reason: "validation", issue: "review_stale", itemIndex: index, expectedKind: target.kind })
        interrupted = true
        return pending
    })
    return { items, ...(interrupted && { interrupted }) }
}

export function deliveredProgress(turn: Turn, blocks: AssistantBlock[]): TaskProgress | undefined {
    const report = turn.taskProgress
    if (!report) return
    const draft = blocks.find(block => block.kind === "draft")
    if (draft && turn.delivery && (turn.reviewRevision || turn.targets?.length || turn.delivery.requirements.some(i => i.proof))) {
        const verified = finalReport(turn, draft, report)
        const completed = verified.items.filter(item => item.status === "completed").length
        turn.options.record?.({ kind: "decision", tool: "review_delivery", reason: "review",
            completed, pending: verified.items.filter(isActiveTask).length })
        return turn.privateContext || turn.privateTask ? { ...verified, privateContext: true } : verified
    }
    if (reportIssues(turn, report, draft).length) return
    const verified = { ...report, items: report.items.map(item => {
        if (item.evidence?.length || item.status !== "completed") return item
        const evidence = !draft && priorCompletion(turn, item)?.evidence
        return evidence ? { ...item, evidence } : item
    }) }
    return turn.privateContext || turn.privateTask ? { ...verified, privateContext: true } : verified
}
