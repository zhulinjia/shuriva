import { isDeepStrictEqual } from "node:util"
import type { AssistantBlock, AssistantError } from "../../shared/schemas/assistant-turn.js"
import type { TransformProposal } from "../../shared/schemas/transform-access.js"
import { workspaceOperationsSchema } from "../workspaces/editing/schemas/operations.js"
import type { Candidates } from "./candidates.js"
import type { PendingDisplay } from "./display-edit.js"
import type { DisplayReferences } from "./display-scope.js"
import { draftDiagnostics, type DraftRequest, type WorkspaceDraftDiagnostic } from "./draft-validation.js"
import type { AssistantEvidence } from "./evidence.js"
import { aiFailure } from "./failure.js"
import type { GenerationScope } from "./generation-sources.js"
import type { TurnBudget } from "./model-budget.js"
import { draftFeedback, rejectionFeedback, schemaFeedback, type Feedback } from "./validation-feedback.js"
import { correctFilter } from "./filter-correction.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import type { ModelStep } from "./schemas/model-output.js"
import type { WorkspaceDraftIssue, WorkspaceToolEvent, WorkspaceToolResult } from "./tools/types.js"
import type { TransformPlan } from "./transform-plan.js"
import { targetQuestion } from "./targeted-edit.js"
import { nextStep, prepareTurn } from "./turn-planning.js"
import { avoidRepeat, reviewQuestion, type QuestionFeedback } from "./turn-questions.js"
import { reviewProposal, sameSqlOperation } from "./turn-proposals.js"
import { emptyPage, isReadTool, metadataRead, reuseRead, TurnReads, type ReadDecision } from "./turn-reads.js"
import { checkDelivery, invalidDecision, optionalSummaryFailed, recoverTurn } from "./turn-recovery.js"
import { correctedStep, prepareQueryCorrection, recheckMissingPages, resubmit, reviewDraftFailure, unavailableBinding, type TurnRepair } from "./turn-repair.js"
import { TurnResults } from "./turn-results.js"
import { prepareFieldCorrection } from "./field-correction.js"
import type { WorkspaceModel } from "./workspace-model.js"
import type { WorkspaceTools } from "./workspace-tools.js"

export type TurnUsage = { requests: number; bytes: number; repair: "none" | "attempted" | "accepted"; readDecisions?: ReadDecision[] }
export type TurnOptions = {
    onDialogue?(reference?: string): void
    record?: import("./turn-trace.js").TraceWriter
    transformProtocol?: boolean
    onProposal?(value: TransformProposal): void
    session: string
    assertCurrent(): void
    signal?: AbortSignal
    onStage?(stage: AssistantError["stage"]): void
    onModel?(model: string): void
    onToolEvent?(event: WorkspaceToolEvent): void
    onDraftRejected?(diagnostics: readonly WorkspaceDraftDiagnostic[], rule?: import("../../shared/schemas/assistant-trace.js").DraftRule): void
    onUsage?(usage: TurnUsage): void
}

export type Turn = {
    model: WorkspaceModel
    tools: WorkspaceTools
    context: DraftRequest & { surface: "create" | "edit" }
    planning?: object
    focusedOwner?: string
    targetId?: string
    transformPlan?: TransformPlan
    displayRefs?: DisplayReferences
    pendingDisplay?: PendingDisplay
    scope: GenerationScope
    candidates: Candidates
    evidence: AssistantEvidence
    signal: AbortSignal
    deadline: number
    budget: TurnBudget
    lastRejection(): readonly WorkspaceDraftDiagnostic[] | undefined
    usage: TurnUsage
    options: TurnOptions
    check(): void
}

type Call = Extract<ModelStep, { kind: "call" }>

// Scoped to a single run. Queued metadata and repairs share the original budgets and evidence.
type Progress = {
    readonly reads: TurnReads
    readonly results: TurnResults
    readonly onlySource?: string
    readonly canEdit: boolean
    editPlan?: EditPlan
    batchAdvanced?: boolean
    skipRules?: boolean
    pending: ModelStep[]
    previous?: Call
    sqlReview?: AssistantBlock
    rejectedSql?: Call
    validation?: Feedback[]
    retryStepAt?: number
    questionFeedback?: QuestionFeedback
    redirectAt?: number
    repair?: TurnRepair
}

// A layout-only draft has no new data to explain. Return the checked draft
// without a second model action, preserving its original presentation mode.
function layoutOnly(candidate: unknown) {
    const parsed = workspaceOperationsSchema.safeParse(candidate)
    return parsed.success && parsed.data.operations.every((op) => op.type === "component.move" || op.type === "layout.update")
}

async function selectStep(turn: Turn, progress: Progress, index: number) {
    const { context, tools, budget, candidates } = turn
    const { editPlan, results, reads, onlySource, canEdit, repair, retryStepAt, redirectAt } = progress
    const task = candidates.accepted || turn.pendingDisplay ? undefined :
        candidates.task.guide(editPlan, (id, table) => !!reads.find(metadataRead("describe_dataset", { sourceId: id, tableName: table })),
            Math.min(budget.planBytes / 4, budget.limits.toolOutputBytes))
    const plan = editPlan
    const prompt = {
        ...context, ...(progress.validation && { validation: progress.validation }), ...(task && { task }), ...(plan && { editPlan: plan }),
        ...(candidates.remainingPlan && { remainingOperationsOnly: true }),
        results: results.observations(),
        ...(progress.questionFeedback?.at === index && { invalidQuestion: progress.questionFeedback.message }),
    }
    if (repair) return correctedStep(turn, prompt, repair)
    const restricted = (reads.reuse || progress.skipRules) && !candidates.accepted
        ? { tools: tools.afterReuse(reads.reuse?.tool ?? "get_business_rules", editPlan) } : undefined
    const skipRules = progress.skipRules
    progress.skipRules = false
    const decision = progress.pending.shift() ?? await nextStep(turn, {
        ...prompt,
        ...reads.prompt(budget.remainingRequests, tools.remainingCalls, canEdit, !!candidates.accepted),
        ...(skipRules && { knownEmptyRules: true }),
        ...(retryStepAt === index && {
            missingStep: true,
            invalidStep: editPlan && editPlan.actions[0]?.kind !== "other"
                ? "尚未提交可用的修改。请依据核实结果落实编辑计划，缺少必要业务选择时才提出一个问题。"
                : "上一步无效，没有执行。请根据已有结果只提交一个可用操作，或直接回答。需要确认时只问一个业务问题。",
        }),
        ...(redirectAt === index && { checkDestination: true }),
    }, undefined, restricted)
    if (candidates.accepted && decision.kind !== "finish") throw aiFailure("ai_invalid_tool_call")
    if (decision.kind === "call") {
        if (!Object.hasOwn(tools.tools, decision.tool)) throw aiFailure("ai_invalid_tool_call")
        // Raw envelopes must pass the same read checks as a batch before execution.
        if (isReadTool(decision.tool)) metadataRead(decision.tool, decision.args, onlySource)
    }
    if (decision.kind !== "metadata") return decision
    if (decision.calls.some(({ tool }) => !Object.hasOwn(tools.tools, tool))) throw aiFailure("ai_invalid_tool_call")
    const pending = reads.pending(decision.calls, onlySource)
    progress.pending = pending
    return pending.shift()!
}

// No rejected call, provider text or argument is replayed. A correction is
// already restricted to its own contract and must never reopen the full catalog.
async function decide(turn: Turn, progress: Progress, index: number): Promise<Call | AssistantBlock[] | undefined> {
    try {
        const step = await selectStep(turn, progress, index)
        if (step.kind !== "finish") return step
        const decision = reviewQuestion(turn, step, index, progress)
        if (decision === "retry") return
        return decision ?? await finishTurn(turn, progress, step)
    } catch (error) {
        if (turn.candidates.accepted && optionalSummaryFailed(error)) return deliverDraft(turn)
        if (invalidDecision(error) && !rejectionFeedback(error) && progress.reads.reuse && !progress.repair) {
            const stopped = progress.reads.blockedAfterReuse()
            if (stopped) {
                await checkDelivery(turn)
                turn.options.record?.({ kind: "decision", reason: "repeat_read" })
                return stopped
            }
        }
        if (!invalidDecision(error) || progress.questionFeedback || (progress.repair && !rejectionFeedback(error)) ||
            turn.budget.stalled() || !turn.budget.correct()) throw error
        await checkDelivery(turn)
        turn.options.record?.({ kind: "decision", reason: "retry" })
        progress.retryStepAt = index + 1
        progress.validation = rejectionFeedback(error) ?? [{ code: "invalid_step", path: [],
            reason: "只调用当前提供的工具，严格按其输入结构填写。"}]
    }
}

async function deliverDraft(turn: Turn) {
    turn.options.onStage?.("delivery")
    await checkDelivery(turn)
    if (!turn.candidates.accepted) throw aiFailure("ai_invalid_reference")
    turn.options.record?.({ kind: "decision", reason: "draft_only" })
    return [turn.candidates.accepted]
}

async function finishTurn(turn: Turn, { editPlan, results }: Progress,
    step: Extract<ModelStep, { kind: "finish" }>): Promise<AssistantBlock[]> {
    const { scope, signal, check, candidates, options: { onStage } } = turn
    onStage?.("delivery")
    await scope.assertStructureCurrent(signal)
    check()
    if (editPlan && editPlan.actions[0]?.kind !== "other" && !candidates.accepted &&
        !step.blocks.some((block) => block.kind === "question")) {
        turn.options.record?.({ kind: "decision", reason: "missing_edit" })
        // A success claim without an applicable edit is a missing step. Reuse
        // the turn's correction allowance before asking the user to intervene.
        throw aiFailure("ai_invalid_response")
    }
    const blocks = results.deliver(step.blocks, candidates.accepted)
    if (blocks.some(block => block.kind === "question")) turn.options.record?.({ kind: "decision", reason: "model_question" })
    return blocks
}

function needsDestination(turn: Turn, progress: Progress, { tool, args }: Call) {
    const { candidates, context } = turn
    const { canEdit, editPlan, repair, reads } = progress
    // A selected table can be used to extend an existing workspace even
    // when the tool cannot see any of its current components.
    // A standalone query is terminal and cannot be used as an intermediate probe.
    const plannedEdit = editPlan && editPlan.actions[0]?.kind !== "other"
    if (tool === "query_dataset" && args.independent !== true && candidates.task.appendTarget(editPlan)) return false
    return canEdit && !candidates.accepted && !repair && (plannedEdit || args.independent !== true) &&
        (tool === "query_dataset" || (tool === "propose_workspace" && args.mode === "create")) &&
        (plannedEdit || reads.inspectedWorkspace || "insertion" in context || "continuingEdit" in context)
}

async function runTool(turn: Turn, progress: Progress, index: number, step: Call): Promise<AssistantBlock[] | undefined> {
    const { scope, tools, check, signal, usage, candidates, options: { onStage } } = turn
    const { tool, args } = step
    const { editPlan, canEdit, previous, sqlReview, onlySource, reads, results } = progress
    const plannedEdit = editPlan && editPlan.actions[0]?.kind !== "other"
    onStage?.(tool === "propose_workspace" || tool === "query_dataset" ? "validation" : "tool")
    const liveEdit = tool === "propose_workspace" && (args.mode === "operations" || args.mode === "replace") && args.presentation === "live"
    // A complete planned edit has already passed both authorization and structural checks.
    // Do not ask for another tool decision just to cite an accepted document.
    const plannedDraft = plannedEdit && tool === "propose_workspace" &&
        (args.mode === "operations" || args.mode === "replace" || args.mode === "count")
    const terminalEdit = liveEdit || plannedDraft
    const repeated = isDeepStrictEqual(previous, step)
    const read = metadataRead(tool, args, onlySource)
    if (read && tool === "get_business_rules" && candidates.task.knowsEmptyRules(args)) {
        // This authorized page is already in the prompt. It confers no
        // evidence reference; never fabricate a citation for a skipped read.
        if (progress.pending.length) return
        if (turn.budget.stalled()) throw aiFailure("ai_no_progress")
        turn.options.record?.({ kind: "decision", reason: "reuse" })
        progress.skipRules = true
        return
    }
    const prior = reads.find(read)
    if (read && prior) return reuseRead(turn, reads, read, prior, index)
    if (!tools.remainingCalls) turn.budget.stop("tools")
    if (progress.rejectedSql && (tool === "propose_sql" || tool === "validate_query") &&
        !sameSqlOperation(progress.rejectedSql, step)) {
        await checkDelivery(turn)
        return [{ kind: "question", blocked: "validation", options: [], text: "修正后的 SQL 改变了数据源或操作类型，未执行。" }]
    }
    if (repeated && sqlReview && !candidates.accepted) {
        // The model may ask to validate the very same SQL again. Retain
        // the prior result without spending another tool call or treating
        // validation of a mutation as a request to run it.
        onStage?.("delivery")
        await scope.assertStructureCurrent(signal)
        check()
        return [sqlReview]
    }
    if (repeated && progress.repair) {
        if (tool === "propose_business_rule") return recoverTurn(turn, aiFailure("ai_invalid_tool_call"), "rule")
        throw aiFailure("ai_invalid_workspace")
    }
    if (repeated) throw aiFailure("ai_no_progress")
    progress.sqlReview = undefined
    const result = tools.run(tool, args)
    if (tool === "propose_sql" || tool === "validate_query" || tool === "propose_business_rule") {
        const outcome = await reviewProposal(turn, step, result, canEdit)
        if (outcome.kind === "finish") {
            if (outcome.block.kind === "question") await checkDelivery(turn)
            return [outcome.block]
        }
        progress.sqlReview = outcome.review
        if (outcome.kind === "retry") {
            usage.repair = "attempted"
            progress.rejectedSql = step
            progress.repair = undefined
            progress.validation = !result.ok ? result.validation : undefined
            results.add({ observation: { ref: "r" + index, tool, data: { valid: false, reason: outcome.message } } })
            progress.previous = step
            return
        }
    }
    return handleResult(turn, progress, index, step, result, { read, liveEdit, plannedDraft, terminalEdit })
}

type CallContext = {
    read: ReturnType<typeof metadataRead>
    liveEdit: boolean
    plannedDraft?: boolean
    terminalEdit?: boolean
}

async function rejectDraft(turn: Turn, progress: Progress, step: Call, issues: readonly WorkspaceDraftIssue[]): Promise<AssistantBlock[] | undefined> {
    const { tool, args } = step
    const { usage } = turn
    const { editPlan } = progress
    if (issues.length === 1 && issues[0]) {
        const correction = await correctFilter(turn, step, issues[0])
        if (correction) {
            usage.repair = "attempted"
            progress.previous = step
            progress.repair = { kind: "fields", correction, validation: draftFeedback(issues) }
            return
        }
    }
    if (tool === "propose_workspace" && args.mode === "operations" && issues.some(issue =>
        issue.code === "invalid_document" && isDeepStrictEqual(issue.path, ["operations"]))) {
        const batch = workspaceOperationsSchema.safeParse(args.candidate)
        if (!batch.success) {
            const next = await resubmit(turn, step, schemaFeedback(batch.error, ["candidate"]))
            if (next) {
                turn.options.onDraftRejected?.(draftDiagnostics(issues), issues[0]?.rule)
                usage.repair = "attempted"
                progress.previous = step
                progress.repair = next
                return
            }
        } else if (turn.targetId && batch.data.operations.some(op =>
            "componentId" in op ? op.componentId !== turn.targetId : op.type !== "query.addFilter")) {
            turn.options.record?.({ kind: "decision", reason: "target" })
            await checkDelivery(turn)
            return [targetQuestion()]
        }
    }
    if (tool === "query_dataset" && issues.length && issues.every(i => i.code !== "unconfirmed_query_value")) {
        const validation = draftFeedback(issues)
        const next = await resubmit(turn, step, validation)
        if (next) {
            turn.options.onDraftRejected?.(draftDiagnostics(issues), issues[0]?.rule)
            usage.repair = "attempted"
            progress.previous = step
            progress.repair = next
            return
        }
    }
    const outcome = await reviewDraftFailure(turn, {
        step, issues, editPlan,
    })
    if (Array.isArray(outcome)) return outcome
    turn.options.record?.({ kind: "decision", reason: "repair" })
    progress.previous = step
    progress.repair = "kind" in outcome ? outcome : { kind: "draft", feedback: outcome }
    usage.repair = "attempted"
}

async function handleResult(turn: Turn, progress: Progress, index: number, step: Call, result: WorkspaceToolResult<unknown>,
    { read, terminalEdit, plannedDraft, liveEdit }: CallContext): Promise<AssistantBlock[] | undefined> {
    const { tool, args } = step
    const { repair, results, reads } = progress
    const { scope, tools, check, signal, usage, candidates, options: { onStage, session }, evidence } = turn
    if (!result.ok && result.code === "invalid_draft" && tool === "propose_workspace" &&
        args.mode === "operations" && usage.repair === "none") {
        const pages = result.issues?.[0]?.missingPages
        if (pages?.length) result = await recheckMissingPages(turn, step, pages)
    }
    if (!result.ok && tool === "propose_workspace" && result.code === "invalid_draft" &&
        result.issues?.length && result.issues.every(issue => issue.code === "invalid_document" && !issue.repairable)) {
        const correction = await prepareFieldCorrection(turn, step, result.issues)
        if (correction) {
            progress.repair = { kind: "fields", correction, validation: draftFeedback(result.issues) }
            return
        }
    }
    if (!result.ok && tool === "query_dataset" && (result.code === "invalid_input" || result.code === "scope_restricted")) {
        const next = await prepareQueryCorrection(turn, step, index, results)
        if (next.kind !== "execute") {
            progress.repair = next
            return
        }
        check()
        result = tools.run(tool, next.args)
    }
    if (!result.ok) {
        if (result.code === "scope_restricted" && read && !candidates.accepted &&
            Object.hasOwn(tools.tools, tool) && (tool === "describe_dataset" || tool === "list_datasets" ||
                tool === "list_workspace_capabilities" || tool === "get_business_rules")) {
            progress.pending = []
            progress.repair = await unavailableBinding(turn, step)
            return
        }
        if (result.code === "invalid_input" && result.validation &&
            (tool === "propose_business_rule" || tool === "propose_workspace")) {
            const next = await resubmit(turn, step, result.validation)
            if (next) {
                progress.repair = next
                progress.previous = step
                usage.repair = "attempted"
                return
            }
        }
        if (result.code === "invalid_draft") return rejectDraft(turn, progress, step, result.issues ?? [])
        const failure = aiFailure(result.code === "budget_exhausted" ? "ai_tool_budget_exhausted"
            : result.code === "output_limit" ? "ai_context_too_large" : "ai_invalid_tool_call")
        if (tool === "propose_business_rule") return recoverTurn(turn, failure, "rule")
        throw failure
    }
    const layoutDraft = tool === "propose_workspace" && args.mode === "operations" && !terminalEdit && layoutOnly(args.candidate)
    if (tool === "query_dataset" || terminalEdit || layoutDraft || repair?.kind === "fields") {
        onStage?.("delivery")
        await scope.assertStructureCurrent(signal)
        check()
        if (!candidates.accepted || (plannedDraft && candidates.accepted.mode !== "edit") ||
            ((tool === "query_dataset" || liveEdit) && candidates.accepted.presentation !== "live")) throw aiFailure("ai_invalid_reference")
        if (usage.repair === "attempted") usage.repair = "accepted"
        return [candidates.accepted]
    }
    if (tool === "propose_workspace") {
        await scope.assertStructureCurrent(signal)
        check()
        if (repair) usage.repair = "accepted"
        progress.repair = undefined
    }
    progress.previous = step
    const ref = "r" + index
    const prior = read && reads.equivalent(read, result.data)
    if (read && prior) {
        if (progress.pending.length) return
        if (!progress.batchAdvanced) return reuseRead(turn, reads, read, prior, index)
        progress.batchAdvanced = false
        turn.budget.advanced()
        return
    }
    const block = evidence.block(session, scope, tool, args, ref)
    reads.record(read, ref, block, result.data)
    // A batch is one model decision. Do not charge duplicate rule reads
    // already answered by its own table description, or let ordering decide progress.
    if (read) {
        while (progress.pending.length) {
            const next = progress.pending[0]!
            if (next.kind !== "call" || !reads.find(metadataRead(next.tool, next.args, progress.onlySource))) break
            progress.pending.shift()
        }
        progress.batchAdvanced ||= !emptyPage(tool, result.data)
        if (!progress.pending.length) {
            if (progress.batchAdvanced) {
                turn.budget.advanced()
                if (progress.questionFeedback && progress.questionFeedback.at <= index) progress.questionFeedback = undefined
            } else if (turn.budget.stalled()) throw aiFailure("ai_no_progress")
            progress.batchAdvanced = false
        }
    }
    results.add({
        observation: { ref, tool, data: result.data },
        draft: tool === "propose_workspace" ? candidates.accepted : undefined,
        evidence: block,
    })
}

export async function runTurn(turn: Turn): Promise<AssistantBlock[]> {
    let blocks: AssistantBlock[]
    try {
        blocks = await executeTurn(turn)
    } catch (error) {
        blocks = await recoverTurn(turn, error)
    }
    return avoidRepeat(turn, blocks)
}

async function executeTurn(turn: Turn): Promise<AssistantBlock[]> {
    const { scope, tools, check, signal, budget, options: { onStage } } = turn
    const sources = scope.scopeSummary()
    const onlySource = sources.length === 1 ? sources[0]?.id : undefined
    const canEdit = Object.hasOwn(tools.tools, "describe_workspace") && Object.hasOwn(tools.tools, "query_dataset")
    const initial = await prepareTurn(turn)
    if ("blocks" in initial) return initial.blocks
    const progress: Progress = { ...initial, results: new TurnResults(), reads: new TurnReads(), onlySource, canEdit }
    for (let index = 1; ; index++) {
        check()
        onStage?.("model")
        const step = await decide(turn, progress, index).catch(error => {
            if (progress.repair?.kind === "resubmit" && progress.repair.original.tool === "propose_business_rule")
                return recoverTurn(turn, error, "rule")
            throw error
        })
        if (!step) continue
        if (Array.isArray(step)) return step
        const mismatch = progress.editPlan?.actions[0]?.kind === "other" && step.tool === "propose_workspace" &&
            (step.args.mode === "operations" || step.args.mode === "replace")
        if (mismatch && !budget.correct()) throw aiFailure("ai_invalid_workspace")
        if (mismatch || step.tool === "replan" && progress.repair) {
            await checkDelivery(turn)
            const repair = progress.repair
            const validation = mismatch ? [{ code: "destination", path: ["actions", 0, "kind"],
                reason: "other 声明不改工作台，但后续操作要修改工作台。请重新规划相符的动作，或保持独立查询。" }]
                : repair?.kind === "draft" ? repair.feedback.validation : repair?.validation
            turn.usage.repair = "attempted"
            turn.options.record?.({ kind: "decision", reason: "retry" })
            turn.candidates.restart()
            progress.reads.resumePlanning()
            progress.skipRules = false
            progress.batchAdvanced = false
            const fresh = await prepareTurn(turn, validation)
            if ("blocks" in fresh) return fresh.blocks
            progress.editPlan = fresh.editPlan
            progress.pending = fresh.pending
            progress.repair = undefined
            progress.previous = undefined
            progress.redirectAt = undefined
            progress.questionFeedback = undefined
            progress.validation = validation
            continue
        }
        if (needsDestination(turn, progress, step)) {
            await scope.assertStructureCurrent(signal)
            check()
            if (progress.redirectAt || !budget.correct()) {
                onStage?.("delivery")
                turn.options.record?.({ kind: "decision", reason: "destination" })
                return [{ kind: "question", text: "要在当前工作台中继续修改，还是另开一个独立查询？", options: [] }]
            }
            progress.validation = [{ code: "destination", path: ["independent"], reason: "当前修改必须提交到原工作台。独立查询要明确声明独立目标并使用独立计划。" }]
            progress.redirectAt = index + 1
            continue
        }
        progress.validation = undefined
        const blocks = await runTool(turn, progress, index, step)
        if (blocks) return blocks
        if (turn.candidates.accepted && !budget.remainingRequests) return deliverDraft(turn)
    }
}
