import { isDeepStrictEqual } from "node:util"
import { deliveryFacts, hasProof, matchesFact, proofOf } from "./delivery-facts.js"
import { expectedItems, pendingItem } from "./delivery-checklist.js"
import { unfinishedStageItem } from "./workspace-stage.js"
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
    if (item.status !== "completed") return
    return turn.priorTaskProgress?.items.find(({ evidence, ...prior }) =>
        (!turn.context.taskProgressNeedsReview || !!evidence?.length) && isDeepStrictEqual(prior, item))
}

const fieldProofs = new Set(["column"])

// A component ID cannot distinguish visible layout fields from columns that
// only exist in the bound query. Require an actual field reference at delivery.
export function needsLayoutFieldReview(turn: Turn, draft: CandidateBlock) {
    if (!turn.targets?.some(t => fieldProofs.has(t.kind))) return false
    const visible = turn.candidates.reportTargets(draft)
    return draft.document.components.some(c => visible.has(c.id) && c.type === "table" &&
        (c.recordView?.kind === "cards" || c.recordView?.kind === "list"))
}

// Intent and business completion belong to the model. Check only the references
// against the currently visible candidate, never a different or rejected version.
export function reportIssues(turn: Turn, report?: TaskProgress, draft?: CandidateBlock, standalone = false): Feedback[] {
    if (!report) return []
    const ids = draft && turn.candidates.reportTargets(draft)
    const facts = draft && (turn.targets?.length || report.items.some(i => i.evidence?.length)) ? deliveryFacts(turn, draft, turn.targets) : new Map()
    const expected = draft && turn.delivery && turn.targets?.length ? expectedItems(turn, turn.delivery, facts) : undefined
    return report.items.flatMap((item, index) => {
        if (expected && item.status === "completed") {
            const match = expected.find(t => t.taskId === item.id)
            const components = new Set(match?.possibleRefs.map(r => facts.get(r)?.componentId))
            if (!match || match.issue || !components.size || item.componentIds?.some(id => !components.has(id)) ||
                [...components].some(id => !id || !item.componentIds?.includes(id))) {
                return [{ code: "invalid_reference", path: [...(standalone ? [] : ["taskProgress"]), "items", index, "componentIds"],
                    reason: "按本轮事项 ID 和实际目标报告。完成项必须引用所有对应成果所在的组件，缺少时请说明限制。" }]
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
    const coverage = new Map(turn.targetCoverage)
    if (turn.targets?.length && turn.delivery) {
        const facts = deliveryFacts(turn, draft, turn.targets)
        for (const item of expectedItems(turn, turn.delivery, facts)) {
            if (item.issue) continue
            const kinds = item.possibleRefs.map(r => facts.get(r)?.kind)
            coverage.set(item.taskId, { controls: kinds.filter(k => k === "control").length,
                specific: kinds.some(k => k !== "component" && k !== "control") })
        }
    }
    turn.targetCoverage = coverage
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
                ...(staged.stage.continuing && { continuing: staged.stage.continuing }),
                next: "续交增量保留 mode，stage.from 引用此 ref。可附 stage.groups 重排未提交组。无预定组时按本次 targets 分组。本组还要继续可填 stage.more=true。完整重提省略 stage 并列全目标。" },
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
    const stage = draft === turn.checkpoint?.draft ? turn.checkpoint.stage : undefined
    const checks = new Map<string, string>()
    const facts = deliveryFacts(turn, draft, turn.targets, checks)
    const expected = expectedItems(turn, delivery, facts)
    const reviewed = turn.reviewedEffects
    let interrupted = report.interrupted
    const items = expected.map((target, index) => {
        const item = report.items.find(i => i.id === target.taskId)
        const pending = pendingItem(turn, target, expected)
        if (item && item.status !== "completed") return { ...pending, ...item }
        // A checkpoint may already contain valid evidence for part of an item.
        // Its unfinished segments must not become completed on interruption.
        if (stage && unfinishedStageItem(stage, target.taskId)) {
            interrupted = true
            return pending
        }
        const verified = target.possibleRefs.map(ref => facts.get(ref)!)
        if (item && !target.issue && verified.length && item.componentIds?.every(id => verified.some(f => f.componentId === id)) &&
            verified.every(f => item.componentIds?.includes(f.componentId)) &&
            (!reviewed || verified.every(f => !f.effect && f.kind !== "column" ||
                reviewed.some(({ fact, local }) => matchesFact(fact, f) &&
                    isDeepStrictEqual(fact.effect, f.effect) && local === checks.get(f.ref)))) &&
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
    const draft = blocks.find(block => block.kind === "draft")
    const staged = draft && draft === turn.checkpoint?.draft && turn.checkpoint.stage
    const report = turn.taskProgress ?? (staged ? { items: [], interrupted: true as const } : undefined)
    if (!report) return
    if (draft && turn.delivery && (turn.reviewRevision || turn.targets?.length)) {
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
