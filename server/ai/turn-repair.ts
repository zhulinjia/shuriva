import { batchAttempt, failedBatch, failureContext, rejectedField } from "./turn-progress.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { draftRuleSchema, modelToolSchema } from "../../shared/schemas/assistant-trace.js"
import { workspaceOperationsSchema } from "../workspaces/editing/schemas/operations.js"
import { draftDiagnostics } from "./draft-validation.js"
import { aiFailure } from "./failure.js"
import { DRAFT_FEEDBACK_LIMIT, draftFeedback, workspaceFeedback, type Feedback } from "./validation-feedback.js"
import { checkDelivery, recoverCheckpoint, unchangedReason } from "./turn-recovery.js"
import { isSqlTool } from "./tools/propose-sql.js"
import { beginProposalRecovery } from "./workspace-recovery.js"
import { privateDecision } from "./turn-privacy.js"
import { isLocalRepair, rejectedBinding, submittedQuery } from "./proposal-store.js"
import { bindingFailureKey } from "./proposal-difference.js"
import { layoutFailureInput } from "./layout-correction.js"
import { targetQuestion } from "./targeted-edit.js"
import type { Call, Progress, Turn } from "./turn-state.js"
import type { WorkspaceToolResult } from "./tools/types.js"

type Failure = Extract<WorkspaceToolResult<unknown>, { ok: false }>

export async function handleUnchanged(turn: Turn, progress: Progress, step: Call, receipt?: import("../workspaces/editing/unchanged.js").Unchanged): Promise<AssistantBlock[] | undefined> {
    await checkDelivery(turn)
    turn.options.record?.({ kind: "decision", reason: "unchanged" })
    if (turn.checkpoint) return recoverCheckpoint(turn)
    if (!turn.delivery?.allOrNothing && !turn.resumed && !turn.taskProgress?.items.length && !step.args.taskProgress &&
        !turn.recovery && !progress.pending.length) {
        const prefix = receipt?.ownerTitle ? "「" + receipt.ownerTitle + "」的明细" : "本次设置"
        return [{ kind: "text", refs: [], text: prefix + "与当前配置相同，未重复保存。",
            ...(receipt?.subviewOwnerId && { subviewOwnerId: receipt.subviewOwnerId }) }]
    }
    turn.candidates.restart()
    progress.pending = []
    progress.rejectedOperation = "unchanged"
    progress.proposals.clear()
    progress.corrections.discardComparison()
    progress.reads.resumePlanning()
    retryOperation(turn, step, [{ tool: step.tool, path: ["candidate"],
        code: "unchanged", reason: unchangedReason +
            "请核对实际效果，按原目标改用可行方案。若已有证据证明无需更改或仍无法完成，用 explanation 说明依据、限制和未生效部分。" }])
}

// Replanning and ordinary correction spend the same cumulative budget.
export function rejectDecision(turn: Turn, progress: Progress, validation: Feedback[], input: unknown) {
    turn.options.journal?.diagnostic(turn, "decision", validation)
    turn.failures.rejectDecision(validation, progress)
    // A rejected envelope never entered the tool. Keep public diagnostics
    // separate from the last candidate and its validation history.
    if (!turn.privateContext && !privateDecision(turn)) progress.corrections.rejectEnvelope(validation)
    admitCorrection(turn, validation, attempt(turn, input, validation, progress.proposals.active?.original), "decision")
}

export function retryOperation(turn: Turn, step: Call, validation: Feedback[], evidence?: unknown) {
    turn.options.journal?.diagnostic(turn, "plan", validation, step.tool)
    turn.failures.rejectOperation(validation)
    admitCorrection(turn, validation, attempt(turn, step, validation, evidence), "plan")
}

function attempt(turn: Turn, input: unknown, validation: Feedback[], evidence?: unknown) {
    const batch = validation[0]?.batch
    if (batch) {
        const key = input && typeof input === "object" && "calls" in input && Array.isArray(input.calls)
            ? batchAttempt(input.calls.map(call => call.tool)) : input
        return turn.budget.attempt(key, "metadata_only")
    }
    const outcome = validation.map(({ code, tool, path, stage }) => ({ code, tool, path, stage }))
    if (validation.every(issue => issue.callIndex !== undefined)) {
        return turn.budget.attempt(input, outcome.map(item => JSON.stringify(item)).sort(), evidence)
    }
    return turn.budget.attempt(input, outcome, evidence)
}

function admitCorrection(turn: Turn, validation: Feedback[], advancing: boolean,
    failureSource: "decision" | "plan" | "execution" | "reuse") {
    const details = { failureSource, callIndex: validation[0]?.callIndex,
        tool: modelToolSchema.safeParse(validation[0]?.tool).data, stage: validation[0]?.stage, issue: validation[0]?.code,
        ...(validation[0]?.batch && { batch: validation[0].batch }) }
    if (!advancing) {
        turn.options.record?.({ kind: "decision", reason: "no_progress", detail: "same_failure", ...details })
        throw aiFailure("ai_no_progress")
    }
    if (!turn.budget.correct()) turn.budget.stop(turn.budget.stopped ?? "repairs")
    turn.options.record?.({ kind: "decision", reason: "correction", ...details })
}

// Only compare the rejected fields here. The full proposal is still used for
// validation and repair, and these private values never enter the feedback.
function sqlCheck(issue: Feedback) {
    return issue.path.at(-1) === "sql" && (issue.stage === "analysis" || issue.stage === "prepare" || issue.code === "sql_invalid")
}

// Only trend detection can narrow the evidence set. Reusing a rejection
// still requires an exact match of the entire call and its authorization.
export function rejectionContext(turn: Turn, progress: Progress, step: Call, issues: Feedback[]) {
    if (step.tool === "propose_workspace" && issues.length && issues.every(sqlCheck)) {
        const sources = issues.map(({ path }) => Reflect.get(submittedQuery(step.args, path) ?? {}, "datasourceId"))
        if (sources.every(id => typeof id === "string")) {
            return sources.map(id => [progress.reads.queryDependencies(id), turn.workingMemory?.presentedFields(id)])
        }
    }
    return failureContext(turn, progress, step)
}

export function rejectedProposalInput(step: Call, validation: Feedback[]) {
    if (isSqlTool(step.tool) && validation.every(sqlCheck)) {
        const { sourceId, sql, parameters, destination } = step.args
        return { tool: step.tool, sourceId, sql: typeof sql === "string" ? sql.trim() : sql, parameters, destination }
    }
    if (step.tool !== "propose_workspace") return step
    // SQL, layout and control errors can coexist. No single failing rule
    // should hide a changed dependency of another reported error.
    const fields = validation.map(issue => sqlCheck(issue) ? submittedQuery(step.args, issue.path) :
        bindingFailureKey(step, issue) ?? rejectedBinding(step, issue) ??
        layoutFailureInput(step, issue) ?? rejectedField(step.args, issue))
    return { tool: step.tool, mode: step.args.mode, fields: fields.includes(undefined) ? step.args.candidate : fields }
}

function diagnostics(step: Call, failure: Failure, callIndex?: number): Feedback[] {
    const { tool, args } = step
    const describe = tool === "propose_workspace" ? workspaceFeedback : draftFeedback
    const issues = failure.issues?.length ? describe(failure.issues) : failure.validation
    const fallback = {
        path: isSqlTool(tool) && typeof args.sql === "string" ? ["sql"] : [],
        code: failure.code,
        reason: failure.code === "scope_restricted" ? "请从本轮已授权目录重新核实来源、表、字段或目标。"
            : "参数不符合工具协议，请查阅当前工具定义。",
    }
    return (issues?.length ? issues : [fallback]).map(issue => ({ ...issue, tool, ...(callIndex !== undefined && { callIndex }) }))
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
    turn.failures.rejectOperation([{ code: "scope_restricted", tool: step.tool, path: ["target"], reason: scopeReason }])
    return { ...block, text: message ?? block.text, blocked: "validation" }
}

// Explicit confirmation and user-chosen security boundaries are never model fixes.
export async function rejectTool(turn: Turn, progress: Progress, step: Call, failure: Failure, cached = false,
    related: { step: Call; failure: Failure }[] = []): Promise<AssistantBlock[] | undefined> {
    const { tools, budget, options, candidates } = turn
    if (options.journal) {
        for (const entry of [{ step, failure }, ...related]) {
            const index = progress.batchIndex?.get(entry.step)
            const feedback = entry.failure.issues?.length
                ? entry.failure.issues.flatMap(issue => diagnostics(entry.step, { ...entry.failure, issues: [issue] }, index))
                : diagnostics(entry.step, entry.failure, index)
            options.journal.diagnostic(turn, cached ? "reuse" : "execution", feedback, entry.step.tool)
        }
    }
    if (failure.code === "output_limit") budget.stop("output")
    if (failure.code === "budget_exhausted") budget.stop("tools")
    if (failure.code === "unavailable") throw aiFailure("ai_invalid_tool_call")
    const { tool } = step
    const issues = failure.issues ?? []
    const validation = diagnostics(step, failure, progress.batchIndex?.get(step))
    for (const item of related) {
        if (validation.length >= DRAFT_FEEDBACK_LIMIT) break
        validation.push(...diagnostics(item.step, item.failure, progress.batchIndex?.get(item.step))
            .slice(0, DRAFT_FEEDBACK_LIMIT - validation.length))
    }
    if (cached) {
        await checkDelivery(turn)
        options.record?.({ kind: "decision", reason: "reuse", detail: "same_failure", cached: true,
            tool: modelToolSchema.safeParse(tool).data })
        for (const issue of validation) issue.cached = true
    }
    if (issues.length) options.onDraftRejected?.(draftDiagnostics(issues), issues[0]?.rule, issues[0]?.diagnostic)
    else if (tool === "propose_workspace") {
        options.onDraftRejected?.(draftDiagnostics(validation.map(issue => ({
            code: "invalid_document", path: issue.path[0] === "candidate" ? issue.path.slice(1) : issue.path, message: issue.reason,
        }))), draftRuleSchema.safeParse(validation[0]?.code).data)
    }
    if (!cached) await checkDelivery(turn)
    if (turn.targetId && tool === "propose_workspace" && excludedOperation(step, validation)) {
        options.record?.({ kind: "decision", reason: "target" })
        if (turn.checkpoint) return recoverCheckpoint(turn)
        return [blockedTarget(turn, step)]
    }
    if (issues.some(issue => issue.path[0] === "operations" && issue.path[1] === "unchanged")) {
        return handleUnchanged(turn, progress, step)
    }
    const clarification = issues.find(issue => issue.code === "unconfirmed_query_value" || issue.targetBlocked)
    if (clarification) {
        // The previous editor anchor cannot authorize a filter on a different draft.
        if (turn.checkpoint) return recoverCheckpoint(turn, clarification.message)
        if (clarification.targetBlocked && turn.delivery?.goal === "edit") {
            if (clarification.path[1] === "componentId" && turn.targetId) {
                retryOperation(turn, step, [{ tool, code: "unknown_target", path: ["candidate", "operations"], reason: wrongTargetReason }])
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
    const evidence = related.length ? undefined : rejectionContext(turn, progress, step, validation)
    const input = related.length ? failedBatch(turn, progress, [step, ...related.map(item => item.step)]) : rejectedProposalInput(step, validation)
    const advancing = attempt(turn, input, validation, evidence)
    const local = isLocalRepair(progress.decision)
    const repeated = !advancing || budget.progress.repeatedFailure
    const recovered = !advancing && beginProposalRecovery(turn, step, validation)
    if (!recovered) admitCorrection(turn, validation, advancing, cached ? "reuse" : "execution")
    if (isSqlTool(tool)) progress.sql.restrict(turn, step)
    const publicStep = !turn.privateContext && !privateDecision(turn)
    if (!probe) {
        const pathsOnly = tool === "propose_workspace" && (recovered || !!progress.proposals.active?.pathsOnly && local)
        progress.proposals.reject(step, validation, pathsOnly, publicStep, turn)
    }
    if (publicStep) {
        const active = !probe && tool === "propose_workspace" && progress.proposals.active
        const subjects = new Map<number, number>()
        for (const call of [step, ...related.map(item => item.step)]) {
            const index = progress.batchIndex?.get(call)
            const subject = progress.corrections.subject(call)
            if (index !== undefined && subject !== undefined) subjects.set(index, subject)
        }
        progress.corrections.reject(tool, validation, { probe, local, repeated, subjects, subject: progress.corrections.subject(step),
            ...(active && { proposal: { revision: active.revision, comparison: active.difference?.comparison } }) })
    }
}
