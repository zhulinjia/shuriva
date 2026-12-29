import { isDeepStrictEqual } from "node:util"
import { privateDecision } from "./turn-privacy.js"
import { isLabelReplay } from "./statistic-labels.js"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { WorkspaceTableColumn } from "../../shared/schemas/workspace-blocks/table.js"
import { tasksOf } from "./delivery-goal.js"
import { expectedItems } from "./delivery-checklist.js"
import { deliveryFacts, matchesFact } from "./delivery-facts.js"
import { matchTarget } from "./delivery-match.js"
import type { DeliveryTarget } from "./schemas/delivery-target.js"
import { deliveryTargetsSchema } from "./schemas/delivery.js"
import { firstStageSchema, nextStageSchema, stageCreationDeltaSchema, stageEditDeltaSchema } from "./schemas/workspace-stage.js"
import { proposalSchema } from "./schemas/workspace-tool-input.js"
import type { Call, Turn, WorkspaceStage } from "./turn-state.js"
import { parseToolInput, rejectedInput, type Feedback } from "./validation-feedback.js"

function invalid(reason: string, ...path: Feedback["path"]): never {
    throw rejectedInput([{ tool: "propose_workspace", code: "invalid_input", stage: "contract", path, reason }])
}

function groupFor(turn: Turn, input: unknown, submitted: Set<string>): WorkspaceStage {
    const prior = turn.checkpoint
    if (prior && !prior.stage) invalid("已有完整暂存版本，请省略 stage 并重新提交完整提案。", "stage")
    const parsed = prior ? parseToolInput(nextStageSchema, input) : parseToolInput(firstStageSchema, input)
    if (!parsed.success) invalid(prior ? "续交填写 from，可附 groups 调整后续分组。" : "首次分组填写 groups。", "stage")
    const from = "from" in parsed.data ? parsed.data.from : undefined
    if (from !== prior?.ref) invalid("请引用最新的分组暂存版本。", "stage", "from")

    // Only committed groups are immutable. If no next group has been named,
    // the targets of this delta identify it without a redundant declaration.
    const index = prior?.stage ? prior.stage.index + 1 : 0
    const prefix = prior?.stage?.groups.slice(0, index) ?? []
    const upcoming = parsed.data.groups ?? prior?.stage?.groups.slice(index)
    const groups = [...prefix, ...(upcoming?.length ? upcoming : [[...submitted]])]
    const declared = new Set(tasksOf(turn, turn.delivery!).map(t => t.id))
    if (groups.some(ids => new Set(ids).size !== ids.length || ids.some(id => !declared.has(id)))) {
        invalid("每组内仅列本轮已声明的任务 ID，组内不重复，单项可跨组。", "stage", "groups")
    }
    const ids = groups[index]!
    if (submitted.size !== ids.length || ids.some(id => !submitted.has(id))) {
        invalid("请为当前组的每个事项填写 targets，调整分组可同时填写 groups。", "targets")
    }
    const continuing = prior?.stage?.continuing?.filter(id => !submitted.has(id)) ?? []
    if (parsed.data.more) continuing.push(...ids)
    return { groups, index, from, ...(continuing.length && { continuing }) }
}

export function unfinishedStageItem({ groups, index, continuing }: WorkspaceStage, id: string) {
    return continuing?.includes(id) || groups.some((ids, n) => n > index && ids.includes(id))
}

export function stageProgressIssues(turn: Pick<Turn,"delivery"|"priorTaskProgress"|"context"|"resumed"|"checkpoint"|"taskProgress">,
    stage: WorkspaceStage, report?: TaskProgress, standalone = false): Feedback[] {
    const declared = new Set(turn.delivery ? tasksOf(turn, turn.delivery).map(t => t.id) : stage.groups.flat())
    const prior = turn.priorTaskProgress ?? turn.context.taskProgress
    const reports = [prior, turn.checkpoint?.report, turn.taskProgress, report]
    const path = standalone ? ["items"] : ["taskProgress", "items"]
    if (report && (report.items.length !== declared.size || report.items.some(item => !declared.has(item.id)))) {
        return [{ code: "invalid_reference", path, reason: "分组进度须使用本轮完整任务清单。" }]
    }
    for (const id of declared) {
        const index = stage.groups.findIndex(ids => ids.includes(id))
        const submitted = index >= 0 && index <= stage.index
        const unfinished = !submitted || unfinishedStageItem(stage, id)
        const item = report?.items.find(item => item.id === id)
        for (const dependency of reports.flatMap(state => state?.items.find(i => i.id === id)?.dependsOn ?? [])) {
            // A resumed group need not recreate a verified prerequisite.
            // mergeProgress restores this edge when joining the two reports.
            if (!declared.has(dependency) && turn.resumed?.progress.items.some(i => i.id === dependency && i.status === "completed") &&
                !turn.resumed.needsReview.includes(dependency)) continue
            const prerequisite = stage.groups.findIndex(ids => ids.includes(dependency))
            if (!declared.has(dependency) || submitted && (prerequisite < 0 || prerequisite > index ||
                !unfinished && unfinishedStageItem(stage, dependency))) {
                return [{ code: "invalid_reference", path: standalone ? path : ["stage", "groups"],
                    reason: "依赖项必须在当前组或更早的组。" }]
            }
            if (item && !item.dependsOn?.includes(dependency)) {
                return [{ code: "invalid_reference", path, reason: "分组期间更新完整清单时，须保留各事项已声明的依赖。" }]
            }
        }
        if (item?.status === "completed" && unfinished) {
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
    if (!turn.delivery || turn.review || privateDecision(turn) ||
        turn.candidates.remainingPlan || args.checkpoint !== undefined || args.followUp !== undefined) {
        invalid("分组仅用于普通工作台提案，自动暂存和交付。请勿附 checkpoint、followUp 或与专用计划混用。", "stage")
    }
    if (!(turn.delivery.goal === "create" && args.mode === "create" || turn.delivery.goal === "edit" && args.mode === "operations")) {
        invalid("分组创建使用 create，分组编辑使用 operations。", "mode")
    }
    const targets = parseToolInput(deliveryTargetsSchema, args.targets)
    if (!targets.success) throw rejectedInput(targets.validation.map(issue => ({ ...issue, tool: call.tool,
        path: ["targets", ...issue.path] })))
    const stage = groupFor(turn, input, new Set(targets.data.map(t => t.taskId)))
    const prior = turn.checkpoint
    const merged = prior ? append(prior.proposal, args) : args
    const additions = targets.data.filter(t => !prior?.targets?.some(p => isDeepStrictEqual(p, t)))
    const checkpoint = stage.continuing?.length || stage.index + 1 < stage.groups.length ||
        new Set(stage.groups.flat()).size < turn.delivery.requirements.length
    return { ...call, stage, args: { ...merged, targets: [...prior?.targets ?? [], ...additions],
        ...(checkpoint && { checkpoint: true }) } }
}

// A repair can revisit an earlier submission. Only an unchanged prefix from
// the actual checkpoint can count towards the larger internal replay bound.
export function stageReplay(turn: Turn, step: Call) {
    if (isLabelReplay(step)) return "operations"
    if (step.tool !== "propose_workspace" || !step.stage?.index) return "ordinary"
    const prior = turn.checkpoint
    if (!prior?.stage || prior.ref !== step.stage.from || prior.stage.index + 1 !== step.stage.index ||
        !isDeepStrictEqual(prior.stage.groups.slice(0, step.stage.index), step.stage.groups.slice(0, step.stage.index)) ||
        prior.proposal.mode !== step.args.mode) return "invalid"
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

// A script can only be proposed after delivery of its field. Check the
// binding here and retain the original pending obligation for delivery.
function stageTarget(target: DeliveryTarget): DeliveryTarget {
    return target.check === "transform" ? { ...target, check: undefined } : target
}

export function stageIssues(turn: Turn, stage: WorkspaceStage): Feedback[] {
    const checks = new Map<string, string>()
    const facts = deliveryFacts(turn, turn.candidates.accepted!, turn.targets, checks)
    const covered = new Set(stage.groups.slice(0, stage.index + 1).flat())
    const incomplete = expectedItems({ ...turn, targets: turn.targets?.map(stageTarget) }, turn.delivery!, facts).some(item =>
        covered.has(item.taskId) && (item.issue || !item.possibleRefs.length))
    if (incomplete) return [{ code: "invalid_reference", path: ["targets"],
        reason: "当前提案缺少已提交组的必要成果，请核对本组目标并保留先前各组的可见配置。" }]
    const prior = turn.checkpoint
    if (!prior?.stage) return []
    if (overwritesColumn(turn)) return [{ code: "invalid_reference", path: ["candidate"],
        reason: "本组变更覆盖了先前分组已调整的列属性，请保留这些设置，仅提交本组的增量。" }]
    const earlier = new Map<string, string>()
    const before = deliveryFacts(turn, prior.draft, prior.targets, earlier)
    for (const target of prior.targets?.map(stageTarget) ?? []) {
        const current = matchTarget(target, facts).refs.map(ref => facts.get(ref)!)
        const previous = matchTarget(target, before).refs.map(ref => before.get(ref)!)
        if (previous.some(item => !current.some(next => matchesFact(item, next) && earlier.get(item.ref) === checks.get(next.ref)))) {
            return [{ code: "invalid_reference", path: ["candidate"], reason: "本组变更覆盖了已验证的成果，请保留原有绑定。" }]
        }
    }
    return []
}
