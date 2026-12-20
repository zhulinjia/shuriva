import { isDeepStrictEqual } from "node:util"
import type { AssistantBlock, AssistantError } from "../../shared/schemas/assistant-turn.js"
import type { TransformProposal } from "../../shared/schemas/transform-access.js"
import { ServiceError } from "../errors.js"
import { workspaceOperationsSchema } from "../workspaces/editing/schemas/operations.js"
import type { Candidates } from "./candidates.js"
import type { PendingDisplay } from "./display-edit.js"
import type { DisplayReferences } from "./display-scope.js"
import type { DraftRequest, WorkspaceDraftDiagnostic } from "./draft-validation.js"
import type { AssistantEvidence } from "./evidence.js"
import { aiFailure, MissingModelStep } from "./failure.js"
import type { GenerationScope } from "./generation-sources.js"
import { MAX_SENDS } from "./model-budget.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import type { ModelStep } from "./schemas/model-output.js"
import type { WorkspaceToolEvent, WorkspaceToolResult } from "./tools/types.js"
import type { TransformPlan } from "./transform-plan.js"
import { targetQuestion } from "./targeted-edit.js"
import { nextStep, prepareTurn } from "./turn-planning.js"
import { reviewQuestion, type QuestionFeedback } from "./turn-questions.js"
import { reviewProposal } from "./turn-proposals.js"
import { metadataRead, reuseRead, TurnReads, type ReadDecision } from "./turn-reads.js"
import { correctedStep, prepareQueryCorrection, recheckMissingPages, reviewDraftFailure, type TurnRepair } from "./turn-repair.js"
import { TurnResults } from "./turn-results.js"
import { prepareFieldCorrection } from "./field-correction.js"
import type { WorkspaceModel } from "./workspace-model.js"
import type { WorkspaceTools } from "./workspace-tools.js"

export type TurnUsage = { requests: number; bytes: number; repair: "none" | "attempted" | "accepted"; readDecisions?: ReadDecision[] }
export type TurnOptions = {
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
    context: DraftRequest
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
    readonly editPlan?: EditPlan
    pending: ModelStep[]
    previous?: Call
    sqlReview?: AssistantBlock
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

async function selectStep(turn: Turn, progress: Progress, index: number): Promise<ModelStep | AssistantBlock[] | undefined> {
    const { context, scope, tools, check, signal, usage, candidates } = turn
    const { editPlan, results, reads, onlySource, canEdit, repair, retryStepAt, redirectAt } = progress
    const prompt = {
        ...context, ...(editPlan && { editPlan }), ...(candidates.remainingPlan && { remainingOperationsOnly: true }),
        results: results.observations(),
    }
    if (repair) return correctedStep(turn, prompt, repair)
    try {
        const decision = progress.pending.shift() ?? await nextStep(turn, {
            ...prompt,
            ...reads.prompt(MAX_SENDS - Math.max(index - 1, usage.requests), tools.remainingCalls, canEdit, !!candidates.accepted),
            ...(retryStepAt === index && { missingStep: true }),
            ...(progress.questionFeedback?.at === index && { invalidQuestion: progress.questionFeedback.message }),
            ...(redirectAt === index && { checkDestination: true }),
        })
        if (decision.kind === "metadata") {
            if (candidates.accepted ||
                decision.calls.some(({ tool }) => !Object.hasOwn(tools.tools, tool))) throw aiFailure("ai_invalid_tool_call")
            const pending = reads.pending(decision.calls, onlySource)
            if (pending.length > tools.remainingCalls || index + pending.length > MAX_SENDS) throw aiFailure("ai_tool_budget_exhausted")
            progress.pending = pending
            return pending.shift()!
        }
        return decision
    } catch (error) {
        const malformedEdit = canEdit && error instanceof ServiceError && error.reason === "ai_invalid_response"
        if (editPlan && editPlan.actions[0]?.kind !== "other" && retryStepAt && !candidates.accepted &&
            (error instanceof MissingModelStep || malformedEdit)) {
            await scope.assertStructureCurrent(signal)
            check()
            turn.options.record?.({ kind: "decision", reason: "missing_step" })
            return [{ kind: "question", text: "连续两次未收到有效的编辑方案，工作台未修改。请确认具体目标，或换个模型再试。", options: [] }]
        }
        if (!(error instanceof MissingModelStep || malformedEdit) || retryStepAt || candidates.accepted ||
            index >= MAX_SENDS || usage.requests >= MAX_SENDS) throw error
        check()
        await scope.assertStructureCurrent(signal)
        check()
        turn.options.record?.({ kind: "decision", reason: "retry" })
        progress.retryStepAt = index + 1
    }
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
        return [{ kind: "question", text: "尚未生成可应用的修改，原工作台已保留。请确认需要调整的组件和效果。", options: [] }]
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
    // A complete planned edit has already passed both authorization and goal matching.
    // Do not ask for another tool decision just to cite an accepted document.
    const plannedDraft = plannedEdit && tool === "propose_workspace" &&
        (args.mode === "operations" || args.mode === "replace" || args.mode === "count")
    const terminalEdit = liveEdit || plannedDraft
    const repeated = isDeepStrictEqual(previous, step)
    if (repeated && tool === "propose_workspace" && candidates.accepted) {
        // The validated proposal is already available. Do not submit it twice.
        onStage?.("delivery")
        await scope.assertStructureCurrent(signal)
        check()
        return [candidates.accepted]
    }
    if (usage.repair === "accepted") throw aiFailure("ai_invalid_workspace")
    const read = metadataRead(tool, args, onlySource)
    const prior = reads.find(read)
    if (read && prior) return reuseRead(turn, reads, read, prior, index)
    if (repeated && sqlReview && !candidates.accepted) {
        // The model may ask to validate the very same SQL again. Retain
        // the prior result without spending another tool call or treating
        // validation of a mutation as a request to run it.
        onStage?.("delivery")
        await scope.assertStructureCurrent(signal)
        check()
        return [sqlReview]
    }
    if (repeated) throw aiFailure("ai_no_progress")
    progress.sqlReview = undefined
    const result = tools.run(tool, args)
    if (tool === "propose_sql" || tool === "validate_query" || tool === "propose_business_rule") {
        const outcome = await reviewProposal(turn, step, result, canEdit)
        if (outcome.kind === "finish") return [outcome.block]
        progress.sqlReview = outcome.review
        if (outcome.kind === "retry") {
            usage.repair = "attempted"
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

async function handleResult(turn: Turn, progress: Progress, index: number, step: Call, result: WorkspaceToolResult<unknown>,
    { read, terminalEdit, plannedDraft, liveEdit }: CallContext): Promise<AssistantBlock[] | undefined> {
    const { tool, args } = step
    const { editPlan, repair, results, reads } = progress
    const { scope, tools, check, signal, usage, candidates, options: { onStage, session }, evidence } = turn
    if (!result.ok && result.code === "invalid_draft" && tool === "propose_workspace" &&
        args.mode === "operations" && usage.repair === "none") {
        const pages = result.issues?.[0]?.missingPages
        if (pages?.length) result = await recheckMissingPages(turn, step, pages)
    }
    if (!result.ok && usage.repair === "none" && tool === "propose_workspace" && result.code === "invalid_draft" &&
        result.issues?.length && result.issues.every(issue => issue.code === "invalid_document" && !issue.repairable)) {
        const correction = await prepareFieldCorrection(turn, step, index)
        if (correction) {
            progress.repair = { kind: "fields", correction }
            return
        }
    }
    if (!result.ok && tool === "query_dataset" && !repair && (result.code === "invalid_input" || result.code === "scope_restricted")) {
        const next = await prepareQueryCorrection(turn, step, index, results)
        if (next.kind !== "execute") {
            progress.repair = next
            return
        }
        check()
        result = tools.run(tool, next.args)
    }
    if (!result.ok) {
        if (result.code === "invalid_draft") {
            if (turn.targetId && args.mode === "operations" && result.issues?.some(issue =>
                issue.code === "invalid_document" && isDeepStrictEqual(issue.path, ["operations"]))) {
                turn.options.record?.({ kind: "decision", reason: "target" })
                return [targetQuestion()]
            }
            const outcome = await reviewDraftFailure(turn, {
                step, issues: result.issues ?? [], editPlan, index, terminalEdit,
            })
            if (Array.isArray(outcome)) return outcome
            turn.options.record?.({ kind: "decision", reason: "repair" })
            progress.repair = { kind: "draft", feedback: outcome }
            usage.repair = "attempted"
            return
        }
        if (result.code === "budget_exhausted") throw aiFailure("ai_tool_budget_exhausted")
        if (result.code === "output_limit") throw aiFailure("ai_context_too_large")
        throw aiFailure("ai_invalid_tool_call")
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
    const block = evidence.block(session, scope, tool, args, ref)
    reads.record(read, ref, block)
    results.add({
        observation: { ref, tool, data: result.data },
        draft: tool === "propose_workspace" ? candidates.accepted : undefined,
        evidence: block,
    })
}

export async function runTurn(turn: Turn): Promise<AssistantBlock[]> {
    const { scope, tools, check, signal, usage, options: { onStage } } = turn
    const sources = scope.scopeSummary()
    const onlySource = sources.length === 1 ? sources[0]?.id : undefined
    const canEdit = Object.hasOwn(tools.tools, "describe_workspace") && Object.hasOwn(tools.tools, "query_dataset")
    const initial = await prepareTurn(turn)
    if ("blocks" in initial) return initial.blocks
    const progress: Progress = { ...initial, results: new TurnResults(), reads: new TurnReads(), onlySource, canEdit }
    for (let index = 1; index <= MAX_SENDS; index++) {
        check()
        onStage?.("model")
        let step = await selectStep(turn, progress, index)
        if (!step) continue
        if (Array.isArray(step)) return step
        if (step.kind === "finish") {
            const decision = reviewQuestion(turn, step, index, progress)
            if (!decision) return finishTurn(turn, progress, step)
            if (decision === "retry") continue
            step = decision
        }
        if (needsDestination(turn, progress, step)) {
            await scope.assertStructureCurrent(signal)
            check()
            if (progress.redirectAt || usage.requests >= MAX_SENDS || index === MAX_SENDS) {
                onStage?.("delivery")
                turn.options.record?.({ kind: "decision", reason: "destination" })
                return [{ kind: "question", text: "要在当前工作台中继续修改，还是另开一个独立查询？", options: [] }]
            }
            progress.redirectAt = index + 1
            continue
        }
        const blocks = await runTool(turn, progress, index, step)
        if (blocks) return blocks
    }
    throw aiFailure("ai_tool_budget_exhausted")
}
