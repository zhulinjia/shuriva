import { isDeepStrictEqual } from "node:util"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { WorkspaceTableColumn } from "../../shared/schemas/workspace-blocks/table.js"
import { tasksOf } from "./delivery-goal.js"
import { expectedItems } from "./delivery-checklist.js"
import { deliveryFacts, matchesFact } from "./delivery-facts.js"
import { matchTarget } from "./delivery-match.js"
import { deliveryTargetsSchema } from "./schemas/delivery.js"
import { stageCreationDeltaSchema, stageEditDeltaSchema, workspaceStageSchema } from "./schemas/workspace-stage.js"
import { proposalSchema } from "./schemas/workspace-tool-input.js"
import type { Call, Turn, WorkspaceStage } from "./turn-state.js"
import { parseToolInput, rejectedInput, type Feedback } from "./validation-feedback.js"

function invalid(reason: string, ...path: Feedback["path"]): never {
    throw rejectedInput([{ tool: "propose_workspace", code: "invalid_input", stage: "contract", path, reason }])
}

function groupFor(turn: Turn, input: unknown): WorkspaceStage {
    const parsed = parseToolInput(workspaceStageSchema, input)
    if (!parsed.success) invalid("首次分组填写 groups，后续仅用 from 引用最近一次分组暂存版本。", "stage")
    const prior = turn.checkpoint
    if ("from" in parsed.data) {
        if (!prior?.stage || parsed.data.from !== prior.ref) invalid("请引用最新的分组暂存版本。", "stage", "from")
        return { groups: prior.stage.groups, index: prior.stage.index + 1 }
    }
    if (prior) invalid("已有暂存版本。用 from 续交同一分组，或省略 stage 重新提交完整提案。", "stage")
    const { groups } = parsed.data
    const ids = groups.flat()
    const tasks = tasksOf(turn, turn.delivery!)
    if (ids.length !== tasks.length || new Set(ids).size !== ids.length || tasks.some(t => !ids.includes(t.id))) {
        invalid("各组应恰好覆盖本轮所有任务 ID，每项只能出现一次。", "stage", "groups")
    }
    return { groups, index: 0 }
}

export function stageProgressIssues(turn: Pick<Turn,"priorTaskProgress"|"context"|"resumed"|"checkpoint"|"taskProgress">,
    stage: WorkspaceStage, report?: TaskProgress, standalone = false): Feedback[] {
    const group = new Map(stage.groups.flatMap((ids, index) => ids.map(id => [id, index] as const)))
    const prior = turn.priorTaskProgress ?? turn.context.taskProgress
    const reports = [prior, turn.checkpoint?.report, turn.taskProgress, report]
    const path = standalone ? ["items"] : ["taskProgress", "items"]
    if (report && (report.items.length !== group.size || report.items.some(item => !group.has(item.id)))) {
        return [{ code: "invalid_reference", path, reason: "分组进度须使用本轮完整任务清单。" }]
    }
    for (const [id, index] of group) {
        const item = report?.items.find(item => item.id === id)
        for (const dependency of reports.flatMap(state => state?.items.find(i => i.id === id)?.dependsOn ?? [])) {
            // A resumed group need not recreate a verified prerequisite.
            // mergeProgress restores this edge when joining the two reports.
            if (!group.has(dependency) && turn.resumed?.progress.items.some(i => i.id === dependency && i.status === "completed") &&
                !turn.resumed.needsReview.includes(dependency)) continue
            if ((group.get(dependency) ?? Infinity) > index) {
                return [{ code: "invalid_reference", path: standalone ? path : ["stage", "groups"],
                    reason: "依赖项必须在当前组或更早的组。" }]
            }
            if (item && !item.dependsOn?.includes(dependency)) {
                return [{ code: "invalid_reference", path, reason: "分组期间更新完整清单时，须保留各事项已声明的依赖。" }]
            }
        }
        if (item?.status === "completed" && index > stage.index) {
            return [{ code: "invalid_reference", path, reason: "尚未提交的组不能标记已完成。" }]
        }
    }
    return []
}

// Rebuild the model's cumulative input, never a hydrated or saved document.
// The active tool contract then validates every entry against the original scope.
function append(prior: Call["args"], args: Call["args"]) {
    const base = proposalSchema.parse(prior)
    if (args.mode !== base.mode || args.independent !== undefined && args.independent !== base.independent) {
        invalid("续交必须保持此前的工作台模式和独立创建范围。", "mode")
    }
    if (base.mode === "create") {
        const delta = stageCreationDeltaSchema.safeParse(args.candidate)
        if (!delta.success) invalid("创建增量仅提交 queries 和 components 两数组，已有查询直接引用 queryId。", "candidate")
        const { queries, components } = base.candidate
        if (!Array.isArray(queries) || !Array.isArray(components)) invalid("创建提案缺少已核实的基础版本。", "stage")
        return { ...prior, ...args, candidate: { ...base.candidate, queries: [...queries, ...delta.data.queries],
            components: [...components, ...delta.data.components] } }
    }
    const delta = stageEditDeltaSchema.safeParse(args.candidate)
    const { operations } = base.candidate
    if (!delta.success || !Array.isArray(operations)) invalid("编辑增量仅提交本组新增的 operations。", "candidate")
    return { ...prior, ...args, candidate: { ...base.candidate, operations: [...operations, ...delta.data.operations] } }
}

// Strip stage metadata before the tool sees the submission. Only a successful
// replay commits its group index and obligations to the current checkpoint.
export function prepareStageCall(turn: Turn, call: Call): Call {
    if (call.tool !== "propose_workspace" || !Object.hasOwn(call.args, "stage")) return call
    const { stage: input, ...args } = call.args
    if (!turn.delivery || turn.recovery || turn.review || turn.privateTask || turn.privateContext || turn.inspections?.active ||
        turn.candidates.editPlan || args.checkpoint !== undefined || args.followUp !== undefined) {
        invalid("分组仅用于普通工作台提案，自动暂存和交付。请勿附 checkpoint、followUp 或与专用计划混用。", "stage")
    }
    if (!(turn.delivery.goal === "create" && args.mode === "create" || turn.delivery.goal === "edit" && args.mode === "operations")) {
        invalid("分组创建使用 create，分组编辑使用 operations。", "mode")
    }
    const stage = groupFor(turn, input)
    const ids = stage.groups[stage.index]
    const targets = parseToolInput(deliveryTargetsSchema, args.targets)
    if (!targets.success) throw rejectedInput(targets.validation.map(issue => ({ ...issue, tool: call.tool,
        path: ["targets", ...issue.path] })))
    const submitted = new Set(targets.data.map(t => t.taskId))
    if (!ids || submitted.size !== ids.length || ids.some(id => !submitted.has(id))) {
        invalid("请为当前组的每个事项填写 targets，省略其他组的目标。", "targets")
    }
    const prior = turn.checkpoint
    const merged = prior ? append(prior.proposal, args) : args
    return { ...call, stage, args: { ...merged, targets: [...prior?.targets ?? [], ...targets.data],
        ...(stage.index + 1 < stage.groups.length && { checkpoint: true }) } }
}

// A repair can revisit an earlier submission. Only an unchanged prefix from
// the actual checkpoint can count towards the larger internal replay bound.
export function stageReplay(turn: Turn, step: Call) {
    if (step.tool !== "propose_workspace" || !step.stage?.index) return "ordinary"
    const prior = turn.checkpoint
    if (!prior?.stage || prior.stage.index + 1 !== step.stage.index ||
        !isDeepStrictEqual(prior.stage.groups, step.stage.groups) || prior.proposal.mode !== step.args.mode) return "invalid"
    const prefix = proposalSchema.safeParse(prior.proposal).data?.candidate
    const candidate = proposalSchema.safeParse(step.args).data?.candidate
    if (!prefix || !candidate) return "invalid"
    for (const field of step.args.mode === "create" ? ["queries", "components"] : ["operations"]) {
        const first = prefix[field]
        const all = candidate[field]
        if (!Array.isArray(first) || !Array.isArray(all) || !isDeepStrictEqual(first, all.slice(0, first.length))) return "invalid"
        if (field === "operations") {
            return stageEditDeltaSchema.safeParse({ operations: all.slice(first.length) }).success ? "operations" : "invalid"
        }
    }
    return "ordinary"
}

function columnsOf(document: WorkspaceDocument | undefined, id: string) {
    const component = document?.components.find(c => c.id === id)
    const columns = component?.type === "table" ? component.columns : undefined
    return new Map(columns?.map(column => [column.field, column] as const))
}

// Keep local values, including removed settings, out of model-facing facts.
// Compare only properties changed by earlier groups, not the whole column.
function overwritesColumn(turn: Turn) {
    const prior = turn.checkpoint!.draft
    const baseline = prior.mode === "edit" ? turn.candidates.reviewBaseline() : undefined
    const current = turn.candidates.accepted!.document
    for (const id of turn.candidates.reportTargets(prior)) {
        const initial = columnsOf(baseline, id)
        const saved = columnsOf(prior.document, id)
        const next = columnsOf(current, id)
        for (const field of new Set([...initial.keys(), ...saved.keys()])) {
            const before = initial.get(field)
            const checked = saved.get(field)
            const after = next.get(field)
            const properties = Object.keys({ ...before, ...checked }) as (keyof WorkspaceTableColumn)[]
            if (properties.some(key => key !== "field" && !isDeepStrictEqual(before?.[key], checked?.[key]) &&
                !isDeepStrictEqual(checked?.[key], after?.[key]))) return true
        }
    }
    return false
}

// Group coverage checks structural facts only. The final delivery review
// still decides whether these facts meet the user's business requirements.
export function stageIssues(turn: Turn, stage: WorkspaceStage): Feedback[] {
    const facts = deliveryFacts(turn, turn.candidates.accepted!, turn.targets)
    const covered = new Set(stage.groups.slice(0, stage.index + 1).flat())
    const incomplete = expectedItems(turn, turn.delivery!, facts).some(item =>
        covered.has(item.taskId) && (item.issue || !item.possibleRefs.length))
    if (incomplete) return [{ code: "invalid_reference", path: ["targets"],
        reason: "当前提案缺少已提交组的必要成果，请核对本组目标并保留先前各组的可见配置。" }]
    const prior = turn.checkpoint
    if (!prior?.stage) return []
    if (overwritesColumn(turn)) return [{ code: "invalid_reference", path: ["candidate"],
        reason: "本组变更覆盖了先前分组已调整的列属性，请保留这些设置，仅提交本组的增量。" }]
    const before = deliveryFacts(turn, prior.draft, prior.targets)
    for (const target of prior.targets ?? []) {
        const current = matchTarget(target, facts).refs.map(ref => facts.get(ref)!)
        const previous = matchTarget(target, before).refs.map(ref => before.get(ref)!)
        if (previous.some(item => !current.some(next => matchesFact(item, next) &&
            (target.check !== "display" || isDeepStrictEqual(item.display, next.display))))) {
            return [{ code: "invalid_reference", path: ["candidate"], reason: "本组变更覆盖了已验证的成果，请保留原有绑定和指定格式。" }]
        }
    }
    return []
}
