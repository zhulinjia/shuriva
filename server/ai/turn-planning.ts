import { blockedTarget, handleUnchanged, retryPlan, wrongTargetReason } from "./turn-repair.js"
import { SPECIALIST_PROMPT } from "./prompt.js"
import { acceptDeclaration, acceptTargets, canReviseDelivery, checkDestination, withDeliveryDecision } from "./delivery-goal.js"
import { privateDecision, protectContext, protectSubmission } from "./turn-privacy.js"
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
import { combineLabels, compileStatisticLabels, type LabelTask } from "./statistic-labels.js"
import { planningTools, recallTools, withDeliveryTargets } from "./tools/planning.js"
import { projectStep, recordPresentedQueries, requiredContextBytes } from "./step-context.js"
import { prepareStageCall } from "./workspace-stage.js"
import type { TurnResults } from "./turn-results.js"
import type { Call, Progress, Turn } from "./turn-state.js"
import type { WorkspaceModelOptions } from "./workspace-model.js"
import { outsideTarget, wrongTarget } from "./targeted-edit.js"
import { checkBatch, isReadTool, metadataRead } from "./turn-reads.js"
import { checkBatchDeclarations } from "./model-decision.js"

type RequiredCall = { tools?: ToolSet; queueReads?(calls: Call[]): void; dedicated?: boolean; systemPrompt?: string; results?: TurnResults; compactReview?: object; observe(raw: unknown): void; explanation?: never }
    | { explanation: true; systemPrompt: string; dedicated?: never }

// Leave time to revalidate an accepted draft even if the optional final
// explanation stalls. The caller's original deadline and cancellation still win.
const SUMMARY_TIMEOUT_MS = 4_000
const DELIVERY_RESERVE_MS = 5_000

function deliverySignal(turn: Turn, limit: number) {
    const remaining = Math.floor(turn.deadline - performance.now()) - DELIVERY_RESERVE_MS
    if (remaining <= 0) throw aiFailure("ai_timeout")
    return AbortSignal.any([turn.signal, AbortSignal.timeout(Math.min(remaining, limit))])
}

export async function nextStep(turn: Turn, prompt: object,
    planning?: "plan" | "labels", required?: RequiredCall) {
    const span = modelSpan(turn.options.record, planning ?? "step", prompt)
    let summary: AbortSignal | undefined
    try {
        if (turn.candidates.accepted || turn.checkpoint || required?.explanation) {
            const limit = required?.explanation ? turn.budget.limits.explanationSeconds * 1000
                : turn.candidates.accepted && !required?.dedicated ? SUMMARY_TIMEOUT_MS : Infinity
            summary = deliverySignal(turn, limit)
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
    const results = required?.explanation ? undefined : required?.results
    let cancelBeforeSend: (() => void) | undefined
    let tighten = false
    let canTighten = false
    const request: Pick<WorkspaceModelOptions, "systemPrompt" | "signal" | "onTokens" | "onDispatch" | "beforeSend"> = {
        systemPrompt: required?.systemPrompt ??
            (planning === "labels" || turn.inspections?.active ? SPECIALIST_PROMPT : undefined), signal,
        onTokens(usage) { budget.tokens(usage); span.onTokens(usage) }, onDispatch: span.sent,
        beforeSend(bytes) {
            signal.throwIfAborted()
            check()
            if (canTighten && budget.requestIssue(bytes)) {
                cancelBeforeSend?.()
                tighten = true
                throw aiFailure("ai_tool_budget_exhausted")
            }
            if (!required?.explanation && turn.inspections?.active && !budget.requestIssue(bytes)) turn.inspections.chargeMapping()
            budget.reserve(bytes)
        },
    }
    if (required?.explanation) {
        budget.begin(prompt)
        const raw = await waitForGeneration(() => model.request(structuredClone(prompt), {
            ...request, tools: {}, allowFinish: true, allowBatch: false, finishMode: "explanation",
            maxOutputTokens: Math.min(budget.limits.explanationTokens, budget.remainingOutputTokens ?? Infinity),
        }), signal)
        check()
        const parsed = failureStepSchema.safeParse(raw)
        if (!parsed.success) throw aiFailure("ai_invalid_response")
        return { kind: "finish" as const, blocks: parsed.data.blocks.map(block => ({ ...block, refs: [] })) }
    }
    const send = planning && model.planEdit ? model.planEdit.bind(model) : model.request.bind(model)
    const offered = required?.tools ?? (planning === "labels" ? planningTools("labels") : {})
    const revise = !required?.dedicated && planning !== "labels" && !turn.inspections?.active && canReviseDelivery(turn)
    const excludedByGoal = !required?.dedicated && turn.delivery && !turn.inspections?.active
        ? filterByGoal(offered, turn.delivery, revise) : undefined
    const allowBatch = !turn.failures.requiresSingle && !required?.dedicated && planning !== "labels" &&
        !candidates.accepted && !turn.inspections?.active
    const compactReview = required?.dedicated ? required.compactReview : undefined
    // Retry serialization at most once, exclusively when beforeSend intercepted
    // the first body. Never resend after a provider dispatch or a model failure.
    async function dispatch(minimal: boolean): Promise<unknown> {
        const projection = !required?.dedicated && planning !== "labels"
            ? projectStep(prompt, results, budget, minimal, !!offered.describe_workspace) : undefined
        if (projection) span.projected(projection)
        const context = projection ? projection.view : minimal && compactReview ? compactReview : prompt
        const groups = !required?.dedicated && !privateDecision(turn) && !turn.review &&
            !candidates.remainingPlan && (!turn.checkpoint || !!turn.checkpoint.stage) && !!offered.propose_workspace &&
            turn.tools.workspaceModes.some(mode => mode === "operations" || mode === "create")
        if (projection && projection.deferred && turn.tools.remainingCalls && !candidates.accepted &&
            !required?.explanation && !required?.dedicated) Object.assign(offered, recallTools)
        const discovering = "directory" in context && !turn.context.dialogue && !turn.delivery && !planning
        const brief = !!projection && (projection.tight || (!!projection.deferred || planning === "plan" && !results?.observations().length) && !turn.checkpoint &&
            !turn.preflight && !("validation" in prompt) && !!offered.list_workspace_capabilities &&
            !results?.observations().some(item => item.tool === "list_workspace_capabilities"))
        const modelTools = await withDeliveryTargets(offered, discovering, {
            goal: turn.delivery?.goal, groups, continuing: !!turn.checkpoint?.stage, brief,
        })
        canTighten = !minimal && (!!compactReview || !!projection && !projection.tight)
        span.context(context, turn.checkpoint?.stage?.index, turn.taskProgress?.items.filter(item => item.status === "completed").length)
        cancelBeforeSend = budget.begin(context)
        try {
            const response = await waitForGeneration(() => send(structuredClone(context), {
                ...request,
                allowFinish: !required?.dedicated && planning !== "labels" && !turn.inspections?.active,
                allowBatch,
                declareDelivery: !turn.delivery && !required?.dedicated && planning !== "labels" && !turn.inspections?.active && !!offered.propose_workspace,
                reviseDelivery: revise, excludedByGoal,
                finishMode: candidates.accepted ? "summary" : "normal", tools: modelTools, maxOutputTokens: budget.remainingOutputTokens,
                onRejectedSubmission: raw => protectSubmission(turn, raw),
            }), signal)
            if (projection) {
                recordPresentedQueries(candidates, context)
                turn.tools.reserveContext(requiredContextBytes(context, budget, !!offered.describe_workspace))
            }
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
    return parseStep(turn, raw, offered, allowBatch, revise, planning, required)
}

function parseStep(turn: Turn, raw: unknown, offered: ToolSet, allowBatch: boolean, revise: boolean,
    planning?: "plan" | "labels", required?: Exclude<RequiredCall, { explanation: true }>) {
    const { budget, candidates, tools } = turn
    const dedicated = required?.dedicated
    function available(decision: Turn, call: Call, callIndex?: number) {
        if (!tools.withinInput(call.args)) budget.stop("input")
        if (!Object.hasOwn(offered, call.tool)) throw rejectedInput([{
            code: "unavailable_tool", path: ["tool"], reason: "请选择本步提供的工具。", callIndex,
        }])
        if (!dedicated && planning !== "labels" && !turn.inspections?.active) {
            call = acceptDeclaration(decision, call, callIndex, revise)
            checkDestination(decision, call)
            call = prepareStageCall(decision, call)
            call = acceptTargets(decision, call, callIndex)
            if (call.tool === "inspect_field" && typeof call.args.targetRef === "string" && turn.inspections?.blocked(call.args.targetRef, call.args.mode, call.args.display)) {
                throw rejectedInput([{ code: "invalid_reference", path: ["targetRef"], tool: call.tool,
                    reason: "该引用已有核对结果。请复用本轮结果，按需核对其他可用引用或调整方案，勿重复读取。" }])
            }
        }
        return tools.resolve(call)
    }
    if (raw && typeof raw === "object" && "kind" in raw && raw.kind === "metadata") {
        const queue = required?.queueReads
        if (dedicated || !queue) throw aiFailure("ai_invalid_tool_call")
        if (!tools.withinInput(raw)) budget.stop("input")
        const batch = parseToolInput(metadataBatchSchema, raw)
        if (!batch.success) throw rejectedInput(batch.validation)
        if (planning === "labels" || candidates.accepted) throw aiFailure("ai_invalid_tool_call")
        checkBatch(batch.data.calls.map(call => call.tool), !allowBatch)
        checkBatchDeclarations(batch.data.calls)
        return withDeliveryDecision(turn, decision => {
            const calls = batch.data.calls.map((call, i) => available(decision, call, i))
            queue(calls)
            return { ...batch.data, calls }
        })
    }
    const step = parseToolInput((candidates.accepted ? modelStepSchema : replyStepSchema), raw)
    if (!step.success) throw rejectedInput(step.validation)
    const input = step.data
    if (input.kind === "call") return withDeliveryDecision(turn, decision => {
        const call = available(decision, input)
        if (isReadTool(call.tool)) {
            const sources = turn.scope.scopeSummary()
            metadataRead(call.tool, call.args, sources.length === 1 ? sources[0]?.id : undefined)
        }
        return call
    })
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

async function nameStatistics(turn: Turn, tasks: LabelTask[]) {
    const parts: ReturnType<typeof compileStatisticLabels>[] = []
    for (const task of tasks) {
        turn.check()
        const part = await resolveLabels(turn, task.prompt, raw => compileStatisticLabels(task, raw))
        if (!part) throw aiFailure("ai_invalid_response")
        parts.push(part)
    }
    // Even a single checked naming group can exceed the ordinary edit batch.
    return combineLabels(parts)
}

type PlanResult = { blocks: AssistantBlock[] } | { editPlan: EditPlan; pending: ModelStep[] }
    | { invalidPlan: string }

// Planning is one optional action in the same decision loop as reads and proposals.
export async function applyPlan(turn: Turn, progress: Progress, step: Call): Promise<PlanResult> {
    await turn.scope.assertStructureCurrent(turn.signal)
    turn.check()
    try {
        return await applyCheckedPlan(turn, progress, step)
    } catch (error) {
        // Once isolated correction stalls, let the planner reconsider its
        // approach. Do not relay the rejected content, references or diagnostics.
        if (!turn.privateTask || !malformedModelStep(error) || !rejectionFeedback(error)) throw error
        const issue: Feedback = turn.privateTask === "labels"
            ? { tool: "name_fields", code: "label_refs", path: ["labels"],
                reason: "生成的字段名称或引用未通过校验，未应用任何命名。请重新评估可行方式或说明限制。" }
            : { tool: "write_transform", code: "invalid_transform", path: ["source"],
                reason: "脚本生成结果未通过格式校验，未生成可试运行的提案。请评估其他方案或说明限制。" }
        protectContext(turn)
        if (!turn.budget.canCorrect) {
            turn.failures.rejectPlan([issue])
            throw error
        }
        turn.privateTask = undefined
        turn.candidates.restart()
        if (progress.proposals.active) progress.proposals.replan()
        retryPlan(turn, step, [issue])
        return { invalidPlan: "private_output" }
    }
}

async function applyCheckedPlan(turn: Turn, progress: Progress, step: Call): Promise<PlanResult> {
    const { check, candidates, options: { onStage }, signal, scope } = turn
    async function unchanged(receipt: import("../workspaces/editing/unchanged.js").Unchanged): Promise<PlanResult> {
        const blocks = await handleUnchanged(turn, progress, step, receipt)
        return blocks ? { blocks } : { invalidPlan: "unchanged" }
    }
    function invalid(validation: Feedback[], invalidPlan = "invalid_plan"): PlanResult {
        validation = validation.map(issue => ({ ...issue, tool: step.tool }))
        retryPlan(turn, step, validation)
        return { invalidPlan }
    }
    if (step.tool === "plan_transform") {
        turn.privateTask = "script"
        if (!turn.transformPlan) throw aiFailure("ai_invalid_tool_call")
        const result = await turn.transformPlan.propose(step.args)
        if (turn.transformPlan.pending()) turn.lastSpecialist = "script"
        check()
        if ("issues" in result) {
            // The planning loop can change approach. The turn itself stays
            // private, including any later correction or explanation.
            turn.privateTask = undefined
            if (progress.proposals.active) progress.proposals.replan()
            return invalid(result.issues, "transform")
        }
        onStage?.("delivery")
        return { blocks: [result] }
    }
    const parsed = parseToolInput(editPlanSchema, step.args)
    if (!parsed.success) return invalid(parsed.validation)
    const plan = parsed.data
    const conflict = candidates.planConflict(plan)?.reason
    if (conflict) return invalid([{ code: conflict, path: ["actions"],
        reason: "目标不支持所选操作。请根据当前可用组件和能力修正计划。" }], conflict)
    const first = plan.actions[0]
    if (first?.kind === "clarify") {
        turn.options.record?.({ kind: "decision", reason: "model_question" })
    }
    const wrong = turn.targetId ? wrongTarget(plan, turn.targetId) : -1
    if (turn.targetId && wrong >= 0 && !outsideTarget(plan) && turn.delivery?.goal === "edit") {
        return invalid([{ code: "unknown_target", path: ["actions", wrong],
            reason: wrongTargetReason }], "unknown_target")
    }
    if (turn.targetId && (wrong >= 0 || outsideTarget(plan))) {
        turn.options.record?.({ kind: "decision", reason: "target" })
        return { blocks: [blockedTarget(turn, step)] }
    }
    // Validate exclusive actions before dispatch. The order of an invalid
    // combination must not select a different executor or ask the user.
    if (plan.actions.some(a => a.kind === "copy")) {
        const copy = await candidates.copyRecords(plan, signal)
        if (copy) {
            await scope.assertStructureCurrent(signal)
            check()
            if ("issues" in copy) return invalid(copy.issues, "invalid_action")
            onStage?.("delivery")
            return { blocks: [copy] }
        }
    }
    if (plan.actions.some(a => a.kind === "rowEdit")) {
        if (plan.actions.length !== 1) return invalid([{ code: "edit_constraint", path: ["actions"],
            reason: "行编辑入口开关须独立提交。请按原需求重新安排可独立处理的操作，保留其他要求。" }], "invalid_action")
        if (!turn.targetId) return invalid([{ code: "edit_constraint", path: ["actions"],
            reason: "整台编辑请使用 update 的 form 属性，核对并保留原表单字段和其他操作。" }])
        onStage?.("validation")
        const result = candidates.toggleRowEdit(plan)
        if (result.kind === "unchanged") return unchanged(result)
        onStage?.("delivery")
        return { blocks: [result] }
    }
    progress.reads.resumePlanning()
    let editPlan = plan
    const privateView = editPlan.actions.some(a => a.kind === "subview" || (a.kind === "tableColumns" && (a.part || a.language || editPlan.actions.length === 1)))
    const removingAction = editPlan.actions.some((action) => action.kind === "removeAction")
    if (privateView || removingAction) {
        onStage?.("validation")
        const result = privateView ? await candidates.editScopedBlock(editPlan, (prompt, compile) => resolveLabels(turn, prompt, compile), signal)
            : candidates.removeAction(editPlan)
        await scope.assertStructureCurrent(signal)
        check()
        if (result.kind === "unchanged") return unchanged(result)
        // An invalid scoped edit is correctable just like a structural edit.
        // Keep protected display questions and confirmations out of repair prompts.
        if (result.kind === "question" && !result.privateContext &&
            !result.options.length) {
            candidates.restart()
            return invalid([{ path: ["actions"], code: "edit_constraint", reason: result.text }], "invalid_action")
        }
        onStage?.("delivery")
        return { blocks: [result] }
    }
    const prepared = candidates.preparePlan(editPlan)
    if (candidates.remainingPlan) editPlan = candidates.remainingPlan
    const compiled = prepared?.kind === "labels" ? await nameStatistics(turn, [prepared])
        : prepared?.kind === "labelGroups" ? await nameStatistics(turn, prepared.tasks) : prepared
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
    if (compiled?.kind === "unchanged") return unchanged(compiled)
    if (compiled?.kind === "text") return { blocks: [first?.kind === "unsupported" ? { ...compiled, modelText: true } : compiled] }
    // Planning alone does not invalidate prior attempts or restore a budget.
    return { editPlan, pending: compiled ? [compiled] : [] }
}
