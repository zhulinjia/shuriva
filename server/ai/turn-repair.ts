import { batchAttempt, failureContext } from "./turn-progress.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { draftRuleSchema, modelToolSchema, traceTargetPropertySchema } from "../../shared/schemas/assistant-trace.js"
import { workspaceOperationsSchema } from "../workspaces/editing/schemas/operations.js"
import { draftDiagnostics } from "./draft-validation.js"
import { aiFailure } from "./failure.js"
import { draftFeedback, type Feedback } from "./validation-feedback.js"
import { checkDelivery, recoverCheckpoint, unchangedReason } from "./turn-recovery.js"
import { isSqlTool } from "./tools/propose-sql.js"
import { beginWorkspaceRecovery } from "./workspace-recovery.js"
import { rejectedBindings, submittedQuery } from "./proposal-store.js"
import { targetQuestion } from "./targeted-edit.js"
import type { Call, Progress, Turn } from "./turn-state.js"
import type { WorkspaceToolResult } from "./tools/types.js"

type Failure = Extract<WorkspaceToolResult<unknown>, { ok: false }>

export async function handleUnchanged(turn: Turn, progress: Progress, step: Call, receipt?: import("../workspaces/editing/unchanged.js").Unchanged): Promise<AssistantBlock[] | undefined> {
    await checkDelivery(turn)
    turn.options.record?.({ kind: "decision", reason: "unchanged" })
    if (turn.checkpoint) return recoverCheckpoint(turn)
    if (!turn.delivery && !turn.resumed) {
        const prefix = receipt?.ownerTitle ? "「" + receipt.ownerTitle + "」的明细" : "本次设置"
        return [{ kind: "text", refs: [], text: prefix + "与当前配置相同，未重复保存。",
            ...(receipt?.subviewOwnerId && { subviewOwnerId: receipt.subviewOwnerId }) }]
    }
    turn.candidates.restart()
    progress.pending = []
    progress.invalidPlan = "unchanged"
    progress.editPlan = undefined
    progress.proposals.clear()
    progress.reads.resumePlanning()
    retryPlan(turn, step, [{ tool: step.tool, path: [step.tool === "plan_workspace" ? "actions" : "candidate"],
        code: "unchanged", reason: unchangedReason +
            "请核对实际效果，按原目标改用可行方案。若已有证据证明无需更改或仍无法完成，用 explanation 说明依据、限制和未生效部分。" }])
}

// A failed display check is not a checkpoint. Return to the original editor,
// keeping the goal, authorization and the same correction budget.
export function retryEffect(turn: Turn, progress: Progress, step: Call, reason: string) {
    const evidence = failureContext(turn, progress, step)
    turn.candidates.accepted = undefined
    turn.candidates.restart()
    progress.editPlan = undefined
    progress.pending = []
    progress.invalidPlan = "review_incomplete"
    progress.proposals.clear()
    progress.reads.resumePlanning()
    retryPlan(turn, step, [{ tool: step.tool, path: ["candidate"], code: "review_incomplete", reason }], evidence)
}

// Replanning and ordinary correction spend the same cumulative budget.
export function rejectDecision(turn: Turn, progress: Progress, validation: Feedback[], input: unknown) {
    turn.failures.rejectDecision(validation, progress)
    admitCorrection(turn, validation, attempt(turn, input, validation, progress.proposals.active?.original))
}

export function retryPlan(turn: Turn, step: Call, validation: Feedback[], evidence?: unknown) {
    turn.failures.rejectPlan(validation)
    admitCorrection(turn, validation, attempt(turn, step, validation, evidence))
}

function attempt(turn: Turn, input: unknown, validation: Feedback[], evidence?: unknown) {
    const batch = validation[0]?.batch
    if (batch) {
        const key = input && typeof input === "object" && "calls" in input && Array.isArray(input.calls)
            ? batchAttempt(input.calls.map(call => call.tool)) : input
        return turn.budget.attempt(key, "metadata_only")
    }
    const outcome = validation.map(({ code, tool, path, stage }) => ({ code, tool, path, stage }))
    return turn.budget.attempt(input, outcome, evidence)
}

function admitCorrection(turn: Turn, validation: Feedback[], advancing: boolean) {
    const [root, index, property] = validation[0]?.path ?? []
    const details = { tool: modelToolSchema.safeParse(validation[0]?.tool).data, stage: validation[0]?.stage, issue: validation[0]?.code,
        ...(validation[0]?.batch && { batch: validation[0].batch }),
        ...(root === "targets" && typeof index === "number" && { targetIndex: index,
            targetProperty: traceTargetPropertySchema.safeParse(property).data }) }
    if (!advancing) {
        turn.options.record?.({ kind: "decision", reason: "no_progress", detail: "same_failure", ...details })
        throw aiFailure("ai_no_progress")
    }
    if (!turn.budget.correct()) turn.budget.stop(turn.budget.stopped ?? "repairs")
    turn.options.record?.({ kind: "decision", reason: "correction", ...details })
}

// Only compare the rejected fields here. The full proposal is still used for
// validation and repair, and these private values never enter the feedback.
function rejectedField(args: Call["args"], { path, code, allowedProperties }: Feedback) {
    let value: unknown = args
    for (const key of path) {
        if (key === "*" || !value || typeof value !== "object" || !Object.hasOwn(value, key)) return
        value = Reflect.get(value, key)
    }
    if (!value || typeof value !== "object") return value
    if (code === "unrecognized_keys") return Object.keys(value).filter(key => !allowedProperties?.includes(key)).sort()
    if (Array.isArray(value) && (code === "too_small" || code === "too_big")) return value.length
    if (!path.length) return
    if (path[0] === "candidate" && path.length === 1 && code === "custom") {
        // Duplicate IDs are reported on the document, not the individual entry.
        return ["queries", "components"].map(key => {
            const items: unknown = Reflect.get(value, key)
            return Array.isArray(items) && items.map(item => item?.id)
        })
    }
    return value
}

function failedInput(step: Call, validation: Feedback[]) {
    if (!validation.every(issue => issue.path.at(-1) === "sql" &&
        (issue.stage === "analysis" || issue.stage === "prepare" || issue.code === "sql_invalid"))) {
        if (step.tool !== "propose_workspace") return step
        const fields = validation.map(issue => rejectedField(step.args, issue))
        // A redacted, synthetic or missing path cannot identify an edit.
        return { tool: step.tool, mode: step.args.mode, fields: fields.includes(undefined) ? step.args.candidate : fields }
    }
    if (isSqlTool(step.tool)) {
        const { sourceId, sql, parameters, destination } = step.args
        return { tool: step.tool, sourceId, sql: typeof sql === "string" ? sql.trim() : sql, parameters, destination }
    }
    const queries = validation.map(issue => submittedQuery(step.args, issue.path))
    return queries.every(Boolean) ? { tool: step.tool, mode: step.args.mode, queries } : step
}

function diagnostics(step: Call, failure: Failure, callIndex?: number): Feedback[] {
    const { tool, args } = step
    const issues = failure.issues?.length ? draftFeedback(failure.issues) : failure.validation
    const fallback = {
        path: isSqlTool(tool) && typeof args.sql === "string" ? ["sql"] : [],
        code: failure.code,
        reason: failure.code === "scope_restricted" ? "请从本轮已授权目录重新核实来源、表、字段或目标。"
            : "参数不符合工具协议，请查阅当前工具定义。",
    }
    return (issues?.length ? issues : [fallback]).map(issue => {
        let path = issue.path
        if (failure.issues && tool === "propose_workspace" && path[0] !== "candidate" &&
            !["editPlan","target","independent","mode","presentation"].includes(String(path[0]))) path = ["candidate", ...path]
        return { ...issue, path, tool, ...(callIndex !== undefined && { callIndex }) }
    })
}

// A known operation excluded by the selected-component schema cannot be
// repaired within this scope. Unknown operation names still need correction.
function excludedOperation({ args }: Call, validation: Feedback[]) {
    const candidate = args.candidate
    if (args.mode !== "operations" || !candidate || typeof candidate !== "object" || !("operations" in candidate)) return false
    const operations = candidate.operations
    return Array.isArray(operations) && validation.some(({ code, path }) => {
        if (code !== "invalid_union" || path.length !== 4 || path[0] !== "candidate" || path[1] !== "operations" ||
            typeof path[2] !== "number" || path[3] !== "type") return false
        const type = operations[path[2]]?.type
        return workspaceOperationsSchema.shape.operations.element.options.some(option => option.shape.type.value === type)
    })
}

export const scopeReason = "操作超出本轮选中的组件、允许操作或共享查询范围，未应用任何更改。"
export const wrongTargetReason = "目标与本轮选中组件不一致，未执行。仅能使用 componentScope.targetComponentId。请根据用户意图纠正引用，确需其他组件时说明范围限制。"

export function blockedTarget(turn: Turn, step: Call, message?: string): AssistantBlock {
    const block = targetQuestion()
    if (turn.delivery?.goal !== "edit" || block.kind !== "question") return block
    turn.failures.rejectPlan([{ code: "scope_restricted", tool: step.tool, path: ["target"], reason: scopeReason }])
    return { ...block, text: message ?? block.text, blocked: "validation" }
}

// Explicit confirmation and user-chosen security boundaries are never model fixes.
export async function rejectTool(turn: Turn, progress: Progress, step: Call, failure: Failure): Promise<AssistantBlock[] | undefined> {
    const { tools, budget, options, candidates } = turn
    if (failure.code === "output_limit") budget.stop("output")
    if (failure.code === "budget_exhausted") budget.stop("tools")
    if (failure.code === "unavailable") throw aiFailure("ai_invalid_tool_call")
    const { tool } = step
    const issues = failure.issues ?? []
    const validation = diagnostics(step, failure, progress.batchIndex?.get(step))
    if (issues.length) options.onDraftRejected?.(draftDiagnostics(issues), issues[0]?.rule, issues[0]?.diagnostic)
    else if (tool === "propose_workspace") {
        options.onDraftRejected?.(draftDiagnostics(validation.map(issue => ({
            code: "invalid_document", path: issue.path[0] === "candidate" ? issue.path.slice(1) : issue.path, message: issue.reason,
        }))), draftRuleSchema.safeParse(validation[0]?.code).data)
    }
    await checkDelivery(turn)
    if (turn.targetId && tool === "propose_workspace" && excludedOperation(step, validation)) {
        options.record?.({ kind: "decision", reason: "target" })
        if (turn.checkpoint) return recoverCheckpoint(turn)
        return [blockedTarget(turn, step)]
    }
    if (issues.some(issue => issue.path[0] === "editPlan" && issue.path[1] === "unchanged")) {
        return handleUnchanged(turn, progress, step)
    }
    const clarification = issues.find(issue => issue.code === "unconfirmed_query_value" || issue.targetBlocked)
    if (clarification) {
        // The previous editor anchor cannot authorize a filter on a different draft.
        if (turn.checkpoint) return recoverCheckpoint(turn, clarification.message)
        if (clarification.targetBlocked && turn.delivery?.goal === "edit") {
            if (clarification.path[1] === "componentId" && turn.targetId) {
                retryPlan(turn, step, [{ tool, code: "unknown_target", path: ["candidate", "operations"], reason: wrongTargetReason }])
                return
            }
            return [blockedTarget(turn, step, clarification.message)]
        }
        candidates.filterQuestion = clarification.filterApproval
        options.record?.({ kind: "decision", reason: clarification.targetBlocked ? "target" : "validation" })
        return [{ kind: "question", text: clarification.message, options: clarification.options ?? [] }]
    }
    progress.pending = []
    progress.reads.discardBatch()
    const { probe } = turn.failures.rejectTool(tool, validation, progress)
    // With no more tool calls, the model may still use a remaining decision
    // to explain the rejection. The next request offers only finish_turn.
    if (!tools.remainingCalls && !budget.canCorrect) budget.stop("tools")
    const evidence = failureContext(turn, progress, step)
    const input = rejectedBindings(step, validation) ?? failedInput(step, validation)
    const advancing = attempt(turn, input, validation, evidence)
    if (!advancing && beginWorkspaceRecovery(turn, progress, step, validation)) return
    admitCorrection(turn, validation, advancing)
    if (!probe) {
        progress.proposals.reject(step, validation)
        if (isSqlTool(tool)) progress.sql.restrict(turn, step)
    }
}
