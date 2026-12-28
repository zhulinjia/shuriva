import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { draftRuleSchema, modelToolSchema, traceTargetPropertySchema } from "../../shared/schemas/assistant-trace.js"
import { workspaceOperationsSchema } from "../workspaces/editing/schemas/operations.js"
import { draftDiagnostics } from "./draft-validation.js"
import { aiFailure } from "./failure.js"
import { draftFeedback, type Feedback } from "./validation-feedback.js"
import { checkDelivery, recoverCheckpoint } from "./turn-recovery.js"
import { isSqlTool } from "./tools/propose-sql.js"
import { isReadTool } from "./turn-reads.js"
import { beginWorkspaceRecovery, correctRecovery } from "./workspace-recovery.js"
import { rejectedBindings, submittedQuery } from "./proposal-store.js"
import { targetQuestion } from "./targeted-edit.js"
import type { Call, Progress, Turn } from "./turn-state.js"
import type { WorkspaceToolResult } from "./tools/types.js"

type Failure = Extract<WorkspaceToolResult<unknown>, { ok: false }>

// All regular corrections use the same progress and budget checks. Split
// recovery has a stricter admission rule and cannot start another split.
export function rejectDecision(turn: Turn, progress: Progress, validation: Feedback[], input: unknown) {
    turn.failures.rejectDecision(validation, progress, !!turn.recovery)
    if (turn.recovery) return correctRecovery(turn, validation)
    admitCorrection(turn, validation, attempt(turn, input, validation, progress.proposals.active?.original))
}

export function retryPlan(turn: Turn, step: Call, validation: Feedback[], evidence?: unknown) {
    turn.failures.rejectPlan(validation)
    admitCorrection(turn, validation, attempt(turn, step, validation, evidence))
}

function attempt(turn: Turn, input: unknown, validation: Feedback[], evidence?: unknown) {
    // Varying arguments or order cannot repair an invalid combination.
    if (validation[0]?.batch) return turn.budget.attempt("batch", "metadata_only")
    const outcome = validation.map(({ callIndex: _position, ...issue }) => issue)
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

// Titles, explanations and other presentation fields cannot fix an SQL
// analysis error. Keep the exact payload for validation and correction.
function failedInput(step: Call, validation: Feedback[]) {
    if (isReadTool(step.tool) && validation.some(issue => issue.code === "unknown_query")) return { tool: step.tool }
    if (!validation.every(issue => issue.path.at(-1) === "sql" &&
        (issue.stage === "analysis" || issue.stage === "prepare" || issue.code === "sql_invalid"))) return step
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
        return [targetQuestion()]
    }
    if (issues.some(issue => issue.path[0] === "editPlan" && issue.path[1] === "unchanged")) {
        options.record?.({ kind: "decision", reason: "unchanged" })
        if (turn.checkpoint) return recoverCheckpoint(turn)
        return [{ kind: "text", refs: [], text: "本次设置与当前配置相同，未重复保存。" }]
    }
    const clarification = issues.find(issue => issue.code === "unconfirmed_query_value" || issue.targetBlocked)
    if (clarification) {
        // The previous editor anchor cannot authorize a filter on a different draft.
        if (turn.checkpoint) return recoverCheckpoint(turn, clarification.message)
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
    const evidence = [progress.editPlan, progress.reads.dependencies(step)]
    if (turn.recovery) {
        correctRecovery(turn, validation)
        return
    }
    const bindings = rejectedBindings(step, validation)
    const advancing = attempt(turn, bindings ?? failedInput(step, validation), validation, evidence)
    if (beginWorkspaceRecovery(turn, progress, step, validation, [evidence, bindings], !advancing)) return
    admitCorrection(turn, validation, advancing)
    if (!probe) {
        progress.proposals.reject(step, validation)
        if (isSqlTool(tool)) progress.sql.restrict(turn, step)
    }
}
