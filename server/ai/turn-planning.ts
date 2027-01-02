import { blockedTarget, handleUnchanged, retryOperation, wrongTargetReason } from "./turn-repair.js"
import { SPECIALIST_PROMPT } from "./prompt.js"
import { admitSubmission, prepareOperation, canReviseDelivery, withDeliveryDecision } from "./delivery-goal.js"
import { privateDecision, protectContext, protectSubmission } from "./turn-privacy.js"
import { filterByGoal } from "./tool-policy.js"
import { generatePrivate } from "./private-generation.js"
import type { ToolSet } from "ai"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { ServiceError } from "../errors.js"
import { parseToolInput, rejectedInput, rejectionFeedback, type Feedback } from "./validation-feedback.js"
import { aiFailure, waitForGeneration } from "./failure.js"
import { modelSpan } from "./trace-events.js"
import { failureStepSchema, metadataBatchSchema, modelStepSchema, replyStepSchema, type ModelStep } from "./schemas/model-output.js"
import { combineLabels, compileStatisticLabels, type LabelTask } from "./statistic-labels.js"
import { planningTools, recallTools, proposalTools } from "./tools/planning.js"
import { projectStep, recordPresentedQueries, requiredContextBytes } from "./step-context.js"
import { workspaceInput } from "./workspace-input.js"
import { prepareStageCall } from "./workspace-stage.js"
import type { TurnResults } from "./turn-results.js"
import type { Call, Progress, Turn } from "./turn-state.js"
import type { WorkspaceModelOptions } from "./workspace-model.js"
import { outsideTarget, wrongTarget } from "./targeted-edit.js"
import { checkBatch } from "./decision-capabilities.js"
import { isReadTool, metadataRead } from "./turn-reads.js"

type RequiredCall = { tools?: ToolSet; repairTool?: string; queueReads?(calls: Call[]): void; dedicated?: boolean; systemPrompt?: string; results?: TurnResults; observe(raw: unknown): void; explanation?: never }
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
    planning?: "labels", required?: RequiredCall) {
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
        const issues = rejectionFeedback(error)
        if (!issues) turn.options.journal?.failure("model", error)
        else if (required?.dedicated || planning === "labels") turn.options.journal?.diagnostic(turn, "decision", issues)
        span.end(malformedModelStep(error) ? "invalid" : "error")
        if (summary?.aborted && !turn.signal.aborted) throw aiFailure("ai_timeout")
        throw error
    }
}

async function readStep(turn: Turn, prompt: object, span: ReturnType<typeof modelSpan>, signal: AbortSignal,
    planning?: "labels", required?: RequiredCall) {
    const { model, check, budget, candidates } = turn
    const results = required?.explanation ? undefined : required?.results
    let cancelBeforeSend: (() => void) | undefined
    let tighten = false
    let canTighten = false
    let projectedBytes: number | undefined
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
            budget.reserve(bytes, projectedBytes)
        },
    }
    if (required?.explanation) {
        budget.begin(prompt)
        const log = turn.options.journal?.request(turn, "explanation", prompt, {})
        const raw = await waitForGeneration(() => model.request(structuredClone(prompt), {
            ...request, tools: {}, allowFinish: true, allowBatch: false, finishMode: "explanation",
            onPresentation: log?.onPresentation,
            maxOutputTokens: Math.min(budget.limits.explanationTokens, budget.remainingOutputTokens ?? Infinity),
        }), signal)
        check()
        log?.adapter()
        turn.options.journal?.submission(turn, raw)
        const parsed = failureStepSchema.safeParse(raw)
        if (!parsed.success) throw aiFailure("ai_invalid_response")
        return { kind: "finish" as const, blocks: parsed.data.blocks.map(block => ({ ...block, refs: [] })) }
    }
    const send = model.request.bind(model)
    const offered = required?.tools ?? (planning === "labels" ? planningTools("labels") : {})
    const revise = !required?.dedicated && planning !== "labels" && !turn.inspections?.active && canReviseDelivery(turn)
    const excludedByGoal = !required?.dedicated && turn.delivery && !turn.inspections?.active
        ? filterByGoal(offered, turn.delivery, revise) : undefined
    if (offered.repair_proposal && !offered[required?.repairTool ?? "propose_workspace"]) delete offered.repair_proposal
    if (!offered.propose_workspace) {
        delete offered.inspect_proposal
        delete offered.check_workspace
    }
    const allowBatch = !(turn.privateContext && turn.failures.requiresSingle) && !required?.dedicated && planning !== "labels" &&
        !candidates.accepted && !turn.inspections?.active
    // Retry serialization at most once, exclusively when beforeSend intercepted
    // the first body. Never resend after a provider dispatch or a model failure.
    async function dispatch(minimal: boolean): Promise<unknown> {
        const projection = !required?.dedicated && planning !== "labels"
            ? projectStep(prompt, results, budget, minimal, !!offered.describe_workspace) : undefined
        projectedBytes = turn.inspections?.active ? undefined : projection?.bytes
        if (projection) span.projected(projection)
        const context = projection ? projection.view : prompt
        const groups = !required?.dedicated && !privateDecision(turn) &&
            (!turn.checkpoint || !!turn.checkpoint.stage) && !!offered.propose_workspace &&
            turn.tools.workspaceModes.some(mode => mode === "operations" || mode === "create")
        if (projection && projection.deferred && turn.tools.remainingCalls && !candidates.accepted &&
            !required?.explanation && !required?.dedicated) Object.assign(offered, recallTools)
        const modelTools = await proposalTools(offered, {
            goal: revise ? undefined : turn.delivery?.goal, groups, continuing: !!turn.checkpoint?.stage,
        })
        canTighten = !minimal && (!!projection && (!projection.tight || !!projection.view.workingMemory ||
            Array.isArray(projection.view.dialogue) && projection.view.dialogue.length > 2))
        span.context(context, turn.checkpoint?.stage?.index, !!modelTools.repair_proposal)
        cancelBeforeSend = budget.begin(context)
        const purpose = required?.dedicated ? "specialist"
            : planning ?? (candidates.accepted ? "summary" : "step")
        const log = turn.options.journal?.request(turn, purpose, context, modelTools)
        try {
            const response = await waitForGeneration(() => send(structuredClone(context), {
                ...request,
                onPresentation: log?.onPresentation,
                onDispatch(bytes, sizes) {
                    turn.tools.presentedProposal = modelTools.propose_workspace
                    span.sent(bytes, sizes, modelTools.propose_workspace
                        ? turn.checkpoint?.stage ? "continuation" : "normal"
                        : undefined)
                },
                allowProgress: !required?.dedicated && planning !== "labels" && !turn.inspections?.active && !!turn.tools.tools.update_task_progress,
                allowFinish: !required?.dedicated && planning !== "labels" && !turn.inspections?.active,
                allowBatch, allowStage: groups,
                excludedByGoal,
                finishMode: candidates.accepted ? "summary" : "normal", tools: modelTools, maxOutputTokens: budget.remainingOutputTokens,
                onRejectedSubmission(raw) {
                    protectSubmission(turn, raw)
                    if (!required?.dedicated && !turn.privateContext && required && !required.explanation && raw && typeof raw === "object" &&
                        "tool" in raw && raw.tool === "propose_workspace" && "args" in raw && offered.propose_workspace)
                        required.observe({ kind: "call", ...raw })
                    log?.adapter()
                    turn.options.journal?.submission(turn, raw, true)
                },
            }), signal)
            log?.adapter()
            if (projection) {
                recordPresentedQueries(turn, context)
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
    turn.options.journal?.submission(turn, raw)
    required?.observe(raw)
    return parseStep(turn, raw, offered, allowBatch, planning, required)
}

function preparePublicCall(decision: Turn, call: Call, callIndex?: number) {
    return prepareStageCall(decision, prepareOperation(decision, workspaceInput(decision, call), callIndex))
}

function parseStep(turn: Turn, raw: unknown, offered: ToolSet, allowBatch: boolean,
    planning?: "labels", required?: Exclude<RequiredCall, { explanation: true }>) {
    const { budget, candidates, tools } = turn
    const dedicated = required?.dedicated
    function available(decision: Turn, call: Call, callIndex?: number) {
        if (!tools.withinInput(call.args)) budget.stop("input")
        if (!Object.hasOwn(offered, call.tool)) throw rejectedInput([{
            code: "unavailable_tool", path: ["tool"], reason: "请选择本步提供的工具。", callIndex,
        }])
        if (!dedicated && planning !== "labels" && !turn.inspections?.active) {
            call = preparePublicCall(decision, call, callIndex)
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
        checkBatch(batch.data.calls.map(call => call.tool), !allowBatch, batch.data.calls.map(call => call.args))
        return withDeliveryDecision(turn, decision => {
            const calls = batch.data.calls.map((call, i) => available(decision, call, i))
            if (calls[0]?.tool !== "inspect_proposal") queue(calls)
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
        if (!dedicated && planning !== "labels") admitSubmission(decision, call)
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
        turn.failures.rejectOperation(rejectionFeedback(error) ?? [])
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

type EditResult = { blocks: AssistantBlock[]; unchanged?: true } | { operation: ModelStep }
    | { rejectedOperation: string }

export async function submitBoundEdit(turn: Turn, progress: Progress, step: Call): Promise<EditResult> {
    await turn.scope.assertStructureCurrent(turn.signal)
    turn.check()
    try {
        return await applyBoundEdit(turn, progress, step)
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
            turn.failures.rejectOperation([issue])
            throw error
        }
        turn.privateTask = undefined
        turn.candidates.restart()
        retryOperation(turn, step, [issue])
        return { rejectedOperation: "private_output" }
    }
}

async function applyBoundEdit(turn: Turn, progress: Progress, step: Call): Promise<EditResult> {
    const { check, candidates, options: { onStage }, signal, scope } = turn
    async function unchanged(receipt: import("../workspaces/editing/unchanged.js").Unchanged): Promise<EditResult> {
        const blocks = await handleUnchanged(turn, progress, step, receipt)
        return blocks ? { blocks, unchanged: true } : { rejectedOperation: "unchanged" }
    }
    function invalid(validation: Feedback[], rejectedOperation = "invalid_plan"): EditResult {
        validation = validation.map(issue => ({ ...issue, tool: step.tool,
            path: issue.path[0] === "actions" ? ["operations", ...issue.path.slice(1)] : issue.path }))
        retryOperation(turn, step, validation)
        return { rejectedOperation }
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
            return invalid(result.issues, "transform")
        }
        onStage?.("delivery")
        return { blocks: [result] }
    }
    const plan = step.edits
    if (!plan) throw aiFailure("ai_invalid_tool_call")
    candidates.restart()
    const wrong = turn.targetId ? wrongTarget(plan, turn.targetId) : -1
    if (turn.targetId && wrong >= 0 && !outsideTarget(plan)) {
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
    const privateView = plan.actions.some(a => a.kind === "subview" || (a.kind === "tableColumns" && (a.part || a.language || plan.actions.length === 1)))
    const removingAction = plan.actions.some((action) => action.kind === "removeAction")
    if (privateView || removingAction) {
        onStage?.("validation")
        const result = privateView ? await candidates.editScopedBlock(plan, (prompt, compile) => resolveLabels(turn, prompt, compile), signal)
            : candidates.removeAction(plan)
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
    const prepared = candidates.compileEdits(plan)
    if (prepared?.kind === "question" && plan.actions.some(a => a.kind === "addRowDetail")) return { blocks: [prepared] }
    const compiled = prepared?.kind === "labels" ? await nameStatistics(turn, [prepared])
        : prepared?.kind === "labelGroups" ? await nameStatistics(turn, prepared.tasks) : prepared
    if (compiled?.kind === "unchanged") return unchanged(compiled)
    if (compiled?.kind !== "call") {
        candidates.restart()
        return invalid([{ code: "edit_constraint", path: ["operations"],
            reason: compiled?.kind === "question" ? compiled.text : "无法从当前对象生成操作。请核对组件或直接提交完整修改。" }])
    }
    return { operation: compiled }
}
