import { isDeepStrictEqual } from "node:util"
import { privateDecision } from "./turn-privacy.js"
import { isLabelReplay } from "./statistic-labels.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { WorkspaceTableColumn } from "../../shared/schemas/workspace-blocks/table.js"
import { firstStageSchema, nextStageSchema, stageCreationDeltaSchema, stageEditDeltaSchema } from "./schemas/workspace-stage.js"
import { proposalSchema } from "./schemas/workspace-tool-input.js"
import type { Call, Turn } from "./turn-state.js"
import { parseToolInput, rejectedInput, type Feedback } from "./validation-feedback.js"

function invalid(reason: string, ...path: Feedback["path"]): never {
    throw rejectedInput([{ tool: "propose_workspace", code: "invalid_input", stage: "contract", path, reason }])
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
        if (!delta.success) invalid("创建增量提交 queries 和 components 两数组，可附合并后的完整 layout，已有查询直接引用 queryId。", "candidate")
        const { queries, components } = base.candidate
        if (!Array.isArray(queries) || !Array.isArray(components)) invalid("创建提案缺少已核实的基础版本。", "stage")
        return { ...prior, ...args, candidate: { ...base.candidate, ...(delta.data.layout && { layout: delta.data.layout }),
            queries: [...queries, ...delta.data.queries],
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
    if (!turn.delivery || privateDecision(turn) ||
        args.checkpoint !== undefined || args.followUp !== undefined) {
        invalid("分组仅用于普通工作台提案，自动暂存和交付。请勿附 followUp 或与专属操作混用。", "continue")
    }
    if (!(turn.delivery.goal === "create" && args.mode === "create" || turn.delivery.goal === "edit" && args.mode === "operations")) {
        invalid("分组创建使用 create，分组编辑使用 operations。", "continue")
    }
    const prior = input && typeof input === "object" && "from" in input ? turn.checkpoint : undefined
    if (prior && !prior.stage) invalid("已有完整暂存版本，省略 baseRef 和 continue 并提交完整提案。", "baseRef")
    const parsed = prior ? parseToolInput(nextStageSchema, input) : parseToolInput(firstStageSchema, input)
    if (!parsed.success) throw rejectedInput(parsed.validation.map(issue => ({ ...issue, tool: call.tool,
        path: [issue.path[0] === "more" ? "continue" : "baseRef"] })))
    if (prior && (!("from" in parsed.data) || parsed.data.from !== prior.ref))
        invalid("续交须引用本轮最新的暂存版本。", "baseRef")
    const stage = prior?.stage ? { index: prior.stage.index + 1, from: prior.ref } : { index: 0 }
    const merged = prior ? append(prior.proposal, args) : args
    return { ...call, stage, args: { ...merged, ...(parsed.data.more && { checkpoint: true }) } }
}

// A repair can revisit an earlier submission. Only an unchanged prefix from
// the actual checkpoint can count towards the larger internal replay bound.
export function stageReplay(turn: Turn, step: Call) {
    if (isLabelReplay(step)) return "operations"
    if (step.tool !== "propose_workspace" || !step.stage?.index) return "ordinary"
    const prior = turn.checkpoint
    if (!prior?.stage || prior.ref !== step.stage.from || prior.stage.index + 1 !== step.stage.index ||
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

export function stageIssues(turn: Turn): Feedback[] {
    if (!turn.checkpoint?.stage || !overwritesColumn(turn)) return []
    return [{ code: "invalid_reference", path: ["candidate"],
        reason: "本次增量覆盖了此前调整的列属性。可保留早先修改，或提交完整新提案。" }]
}
