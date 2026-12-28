import { retryPlan } from "./turn-repair.js"
import { acceptDeclaration, acceptTargets, checkDestination } from "./delivery-goal.js"
import { protectSubmission } from "./turn-privacy.js"
import { filterByGoal } from "./tool-policy.js"
import { generatePrivate } from "./private-generation.js"
import type { ToolSet } from "ai"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { ServiceError } from "../errors.js"
import { parseToolInput, rejectedInput, rejectionFeedback, type Feedback } from "./validation-feedback.js"
import { aiFailure, waitForGeneration } from "./failure.js"
import { modelSpan } from "./trace-events.js"
import { editPlanSchema, type EditPlan } from "../workspaces/editing/schemas/edit-plan.js"
import { failureStepSchema, metadataBatchSchema, modelStepSchema, replyStepSchema, type ModelStep } from "./schemas/model-output.js"
import { compileStatisticLabels } from "./statistic-labels.js"
import { planningTools, recallTools, withDeliveryTargets } from "./tools/planning.js"
import { projectStep, recordPresentedQueries } from "./step-context.js"
import { prepareStageCall } from "./workspace-stage.js"
import type { TurnResults } from "./turn-results.js"
import type { Call, Progress, Turn } from "./turn-state.js"
import type { WorkspaceModelOptions } from "./workspace-model.js"
import { outsideTarget, targetQuestion } from "./targeted-edit.js"
import { recoverTurn } from "./turn-recovery.js"
import { checkBatch } from "./turn-reads.js"

type RequiredCall = { tools?: ToolSet; allowRecall?: boolean; dedicated?: boolean; systemPrompt?: string; results?: TurnResults; compactReview?: object; observe(raw: unknown): void; explanation?: never }
    | { explanation: true; systemPrompt: string; dedicated?: never }

// Leave time to revalidate an accepted draft even if the optional final
// explanation stalls. The caller's original deadline and cancellation still win.
const SUMMARY_TIMEOUT_MS = 4_000
const DELIVERY_RESERVE_MS = 5_000

function deliverySignal(turn: Turn, short: boolean) {
    const remaining = Math.floor(turn.deadline - performance.now()) - DELIVERY_RESERVE_MS
    if (remaining <= 0) throw aiFailure("ai_timeout")
    return AbortSignal.any([turn.signal, AbortSignal.timeout(short ? Math.min(remaining, SUMMARY_TIMEOUT_MS) : remaining)])
}

export async function nextStep(turn: Turn, prompt: object,
    planning?: "plan" | "labels", required?: RequiredCall) {
    const span = modelSpan(turn.options.record, planning ?? "step", prompt)
    let summary: AbortSignal | undefined
    try {
        if (turn.candidates.accepted || turn.checkpoint || required?.explanation) {
            summary = deliverySignal(turn, required?.explanation || !!turn.candidates.accepted && !required?.dedicated)
        }
        const step = await readStep(turn, prompt, span, summary ?? turn.signal, planning, required)
        if (step.kind === "finish") span.end(step.blocks.some(b => b.kind === "question") ? "question" : "finish")
        else if (step.kind === "call") span.end("call", step.tool)
        else span.end("metadata")
        return step
    } catch (error) {
        span.end(malformedModelStep(error) ? "invalid" : "error")
        if (summary?.aborted && !turn.signal.aborted) throw aiFailure("ai_timeout")
        throw error
    }
}

async function readStep(turn: Turn, prompt: object, span: ReturnType<typeof modelSpan>, signal: AbortSignal,
    planning?: "plan" | "labels", required?: RequiredCall) {
    const { model, check, budget, candidates } = turn
    const results = !required?.explanation && required?.results
    let cancelBeforeSend: (() => void) | undefined
    let tighten = false
    let canTighten = false
    const request: Pick<WorkspaceModelOptions, "systemPrompt" | "signal" | "onTokens" | "onDispatch" | "beforeSend"> = {
        systemPrompt: required?.systemPrompt, signal,
        onTokens(usage) { budget.tokens(usage); span.onTokens(usage) }, onDispatch: span.sent,
        beforeSend(bytes) {
            signal.throwIfAborted()
            check()
            if (canTighten && budget.requestIssue(bytes)) {
                cancelBeforeSend?.()
                tighten = true
                throw aiFailure("ai_tool_budget_exhausted")
            }
            budget.reserve(bytes)
        },
    }
    if (required?.explanation) {
        budget.begin(prompt)
        const raw = await waitForGeneration(() => model.request(structuredClone(prompt), {
            ...request, tools: {}, allowFinish: true, allowBatch: false, finishMode: "explanation",
            maxOutputTokens: Math.min(512, budget.remainingOutputTokens ?? 512),
        }), signal)
        check()
        const parsed = failureStepSchema.safeParse(raw)
        if (!parsed.success) throw aiFailure("ai_invalid_response")
        return { kind: "finish" as const, blocks: parsed.data.blocks.map(block => ({ ...block, refs: [] })) }
    }
    const send = planning && model.planEdit ? model.planEdit.bind(model) : model.request.bind(model)
    const { offered, excludedByGoal } = stepTools(turn, planning, required)
    const compactReview = required?.dedicated ? required.compactReview : undefined
    // Retry serialization at most once, exclusively when beforeSend intercepted
    // the first body. Never resend after a provider dispatch or a model failure.
    async function dispatch(minimal: boolean): Promise<unknown> {
        const projection = results && projectStep(prompt, results, budget, minimal, !!offered.describe_workspace)
        if (projection) span.projected(projection)
        const context = projection ? projection.view : minimal && compactReview ? compactReview : prompt
        const groups = !required?.dedicated && !turn.privateContext && !turn.privateTask && !turn.recovery && !turn.review &&
            !turn.inspections?.active && !candidates.editPlan && (!turn.checkpoint || !!turn.checkpoint.stage) &&
            (!turn.delivery || turn.delivery.requirements.length > 1) && !!offered.propose_workspace &&
            turn.tools.workspaceModes.some(mode => mode === "operations" || mode === "create")
        if (projection && projection.deferred && turn.tools.remainingCalls && !candidates.accepted &&
            required?.allowRecall !== false && !required?.dedicated && !("suggestedRepair" in context)) Object.assign(offered, recallTools)
        const discovering = "directory" in context && !turn.context.dialogue && !turn.delivery && !planning
        // On a follow-up the full edit plan remains available. Send the secondary
        // proposal outline first and expand it after discovery or a correction.
        const followUp = planning === "plan" && "lastSavedEdit" in context && !turn.delivery && !turn.priorTaskProgress &&
            !!results && !!offered.plan_workspace
        const brief = !!projection && (projection.tight || (!!projection.deferred || followUp && !results.observations().length) && !turn.checkpoint &&
            !turn.preflight && !("validation" in prompt) && !!offered.list_workspace_capabilities &&
            !results?.observations().some(item => item.tool === "list_workspace_capabilities"))
        const modelTools = await withDeliveryTargets(offered, discovering, {
            goal: turn.delivery?.goal, groups, continuing: !!turn.checkpoint?.stage, brief,
        })
        canTighten = !minimal && (!!compactReview || !!projection && !projection.tight && (projection.deferred > 0 ||
            projection.bytes > budget.remainingInputBytes / 4 || !!offered.propose_workspace && !brief))
        span.context(context, turn.checkpoint?.stage?.index, turn.taskProgress?.items.filter(item => item.status === "completed").length)
        cancelBeforeSend = budget.begin(context)
        try {
            const response = await waitForGeneration(() => send(structuredClone(context), {
                ...request,
                allowFinish: !required?.dedicated && planning !== "labels" && !turn.inspections?.active,
                allowBatch: !turn.failures.rejectedBatches && !required?.dedicated && planning !== "labels" && !candidates.accepted && !turn.inspections?.active,
                declareDelivery: !turn.delivery && !required?.dedicated && planning !== "labels" && !turn.inspections?.active && !!offered.propose_workspace,
                deferReadDelivery: followUp, excludedByGoal,
                finishMode: candidates.accepted ? "summary" : "normal", tools: modelTools, maxOutputTokens: budget.remainingOutputTokens,
                onRejectedSubmission: raw => protectSubmission(turn, raw),
            }), signal)
            if (!required?.dedicated && planning !== "labels") recordPresentedQueries(candidates, context)
            return response
        } catch (error) {
            if (!tighten || minimal) throw error
            signal.throwIfAborted()
            check()
            return dispatch(true)
        }
    }
    const raw = await dispatch(false)
    if (results) results.consumeWindow()
    check()
    protectSubmission(turn, raw)
    required?.observe(raw)
    return parseStep(turn, raw, offered, planning, required?.dedicated)
}

function stepTools(turn: Turn, planning?: "plan" | "labels", required?: Exclude<RequiredCall, { explanation: true }>) {
    const { tools, transformPlan, candidates, delivery } = turn
    const offered = required?.tools ?? (planning === "plan" ? { ...planningTools(planning, !!transformPlan), ...tools.forStep() }
        : planning ? planningTools(planning, !!transformPlan) : candidates.accepted ? {} : tools.forStep(candidates.editPlan))
    if (!required?.dedicated && turn.repeatInspection) {
        delete offered.inspect_field
        turn.repeatInspection = undefined
    }
    const excludedByGoal = !required?.dedicated && delivery && !turn.inspections?.active
        ? filterByGoal(offered, delivery) : undefined
    return { offered, excludedByGoal }
}

function parseStep(turn: Turn, raw: unknown, offered: ToolSet, planning?: "plan" | "labels", dedicated?: boolean) {
    const { budget, candidates, tools } = turn
    function available(call: Call, callIndex?: number) {
        if (!tools.withinInput(call.args)) budget.stop("input")
        if (!dedicated && planning !== "labels" && !turn.inspections?.active) {
            call = acceptDeclaration(turn, call, callIndex)
            checkDestination(turn, call)
            call = prepareStageCall(turn, call)
            call = acceptTargets(turn, call, callIndex)
            if (call.tool === "inspect_field" && typeof call.args.targetRef === "string" && turn.inspected?.has(call.args.targetRef)) {
                turn.repeatInspection = true
                throw rejectedInput([{ code: "invalid_reference", path: ["targetRef"], tool: call.tool,
                    reason: "该字段已探测，结果已在本轮提供。请立即用 propose_workspace 提交可用配置，勿重复读取。" }])
            }
        }
        if (!Object.hasOwn(offered, call.tool)) throw rejectedInput([{
            code: "unavailable_tool", path: ["tool"], reason: "只能使用本次提供的工具。调整实现步骤可先调用 replan，保留已声明的工作台目标。",
            ...(callIndex !== undefined && { callIndex }),
        }])
        return tools.resolve(call)
    }
    if (raw && typeof raw === "object" && "kind" in raw && raw.kind === "metadata") {
        if (dedicated) throw aiFailure("ai_invalid_tool_call")
        if (!tools.withinInput(raw)) budget.stop("input")
        const batch = parseToolInput(metadataBatchSchema, raw)
        if (!batch.success) throw rejectedInput(batch.validation)
        if (planning === "labels" || candidates.accepted) throw aiFailure("ai_invalid_tool_call")
        checkBatch(batch.data.calls.map(call => call.tool), !!turn.failures.rejectedBatches || !!turn.inspections?.active)
        return { ...batch.data, calls: batch.data.calls.map(available) }
    }
    const step = parseToolInput((candidates.accepted ? modelStepSchema : replyStepSchema), raw)
    if (!step.success) throw rejectedInput(step.validation)
    if (step.data.kind === "call") return available(step.data)
    if (planning === "labels") throw aiFailure("ai_invalid_tool_call")
    return step.data
}

function malformedModelStep(error: unknown) {
    return error instanceof ServiceError && (error.reason === "ai_invalid_response" || error.reason === "ai_invalid_tool_call")
}

async function resolveLabels<T>(turn: Turn, prompt: object, compile: (raw: unknown) => T | undefined) {
    return generatePrivate("name_fields", {
        async request(validation) {
            const step = await nextStep(turn, validation ? { ...prompt, validation } : prompt, "labels")
            if (step.kind !== "call") throw aiFailure("ai_invalid_response")
            return step.args
        },
        validate(raw) {
            const result = compile(raw)
            if (!result) throw rejectedInput([{ code: "label_refs", path: ["names"], reason: "核对每个 ref 和名称，完整覆盖任务中的引用。" }])
            return result
        },
        async recheck() {
            await turn.scope.assertStructureCurrent(turn.signal)
            turn.check()
        },
        onRetry: () => turn.options.record?.({ kind: "decision", reason: "repair" }),
    }, turn.budget).catch(error => {
        turn.privateTask = "labels"
        turn.failures.rejectPlan(rejectionFeedback(error) ?? [])
        throw error
    })
}

type PlanResult = { blocks: AssistantBlock[] } | { editPlan: EditPlan; pending: ModelStep[] }
    | { invalidPlan: string }

// Planning is one optional action in the same decision loop as reads and proposals.
export async function applyPlan(turn: Turn, progress: Progress, step: Call): Promise<PlanResult> {
    const { check, candidates, options: { onStage }, signal, scope } = turn
    await scope.assertStructureCurrent(signal)
    check()
    function invalid(validation: Feedback[], invalidPlan = "invalid_plan"): PlanResult {
        validation = validation.map(issue => ({ ...issue, tool: step.tool }))
        retryPlan(turn, step, validation)
        return { invalidPlan }
    }
    if (step.tool === "plan_transform") {
        turn.privateTask = "script"
        if (!turn.transformPlan) throw aiFailure("ai_invalid_tool_call")
        const validation = turn.transformPlan.validate(step.args)
        if (validation) return invalid(validation, "transform")
        try {
            const result = await turn.transformPlan.propose(step.args)
            onStage?.("delivery")
            check()
            return { blocks: [result] }
        } catch (error) {
            return { blocks: await recoverTurn(turn, error, "script") }
        }
    }
    const parsed = parseToolInput(editPlanSchema, step.args)
    if (!parsed.success) return invalid(parsed.validation)
    const plan = parsed.data
    const conflict = candidates.planConflict(plan)?.reason
    if (conflict) return invalid([{ code: conflict, path: ["actions"],
        reason: "目标不支持所选操作。请根据当前可用组件和能力修正计划。" }], conflict)
    const first = plan.actions[0]
    if (first?.kind === "clarify") {
        if (!turn.pendingDisplay && first.incomplete === "displayRule" && progress.invalidPlan !== "display_slots") {
            candidates.displayQuestion = {}
            return invalid([{ code: "display_slots", path: ["actions"], reason: "请提交已有显示条件和缺少的内容。" }], "display_slots")
        }
        turn.options.record?.({ kind: "decision", reason: "model_question" })
    }
    if (turn.targetId && outsideTarget(plan, turn.targetId)) {
        turn.options.record?.({ kind: "decision", reason: "target" })
        return { blocks: [targetQuestion()] }
    }
    if (plan.actions.some(a => a.kind === "copy")) {
        const copy = await candidates.copyRecords(plan, signal)
        if (copy) {
            await scope.assertStructureCurrent(signal)
            check()
            onStage?.("delivery")
            return { blocks: [copy] }
        }
    }
    if (plan.actions.some(a => a.kind === "rowEdit")) {
        if (!turn.targetId) return invalid([{ code: "edit_constraint", path: ["actions"],
            reason: "整台编辑请使用 update 的 form 属性，核对并保留原表单字段和其他操作。" }])
        onStage?.("validation")
        const result = candidates.toggleRowEdit(plan)
        onStage?.("delivery")
        return { blocks: [result] }
    }
    progress.reads.resumePlanning()
    let editPlan = plan
    const usingPending = first?.kind === "displayRule" && first.usePending
    const pending = usingPending ? turn.pendingDisplay : undefined
    if (first?.kind === "displayRule") {
        if (usingPending && !pending?.partial) return invalid([{ code: "display_slots", path: ["actions", 0, "usePending"],
            reason: "先前的显示条件已不可用。请提交完整条件或先询问用户。" }], "display_slots")
        const validation = candidates.displayFeedback(editPlan, turn.displayRefs ?? new Map(), pending)
        if (validation) return invalid(validation, "display_slots")
    }
    const privateView = editPlan.actions.some(a => a.kind === "subview" || (a.kind === "tableColumns" && (a.part || a.language || editPlan.actions.length === 1)))
    const removingAction = editPlan.actions.some((action) => action.kind === "removeAction")
    if (privateView || removingAction || editPlan.actions.some((action) => action.kind === "displayRule")) {
        onStage?.("validation")
        const result = privateView ? await candidates.editScopedBlock(editPlan, (prompt, compile) => resolveLabels(turn, prompt, compile), signal)
            : removingAction ? candidates.removeAction(editPlan)
            : candidates.displayEdit(editPlan, turn.displayRefs ?? new Map(), pending)
        await scope.assertStructureCurrent(signal)
        check()
        // An invalid scoped edit is correctable just like a structural edit.
        // Keep protected display questions and confirmations out of repair prompts.
        if ((privateView || removingAction) && result.kind === "question" && !result.privateContext &&
            !result.options.length) {
            candidates.restart()
            return invalid([{ path: ["actions"], code: "edit_constraint", reason: result.text }], "invalid_action")
        }
        onStage?.("delivery")
        return { blocks: [result] }
    }
    const prepared = candidates.preparePlan(editPlan)
    if (candidates.remainingPlan) editPlan = candidates.remainingPlan
    const compiled = prepared?.kind === "labels"
        ? await resolveLabels(turn, prepared.prompt, raw => compileStatisticLabels(prepared, raw)) ??
            { kind: "question" as const, text: "未能匹配统计字段和显示名，原工作台已保留。请指定要先调整的图表或指标卡。", options: [] }
        : prepared
    if (compiled?.kind === "question" && !editPlan.actions.some(a => a.kind === "clarify") && !compiled.options?.length) {
        await scope.assertStructureCurrent(signal)
        check()
        candidates.restart()
        const validation = "validation" in compiled && Array.isArray(compiled.validation) ? compiled.validation : [{ code: "edit_constraint", path: ["actions"], reason: compiled.text }]
        return invalid(validation, "invalid_action")
    }
    if (compiled?.kind === "question") {
        const modelQuestion = first?.kind === "clarify"
        return { blocks: [{ kind: "question", text: compiled.text, options: compiled.options, ...(modelQuestion && { modelText: true }) }] }
    }
    if (compiled?.kind === "text") return { blocks: [first?.kind === "unsupported" ? { ...compiled, modelText: true } : compiled] }
    // Planning alone does not invalidate prior attempts or restore a budget.
    return { editPlan, pending: compiled ? [compiled] : [] }
}
