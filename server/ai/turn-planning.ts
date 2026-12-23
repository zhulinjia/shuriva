import type { ToolSet } from "ai"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { ServiceError } from "../errors.js"
import { rejectionFeedback, schemaFeedback, type Feedback } from "./validation-feedback.js"
import { aiFailure, waitForGeneration } from "./failure.js"
import { modelSpan } from "./trace-events.js"
import { editPlanSchema, type EditPlan } from "./schemas/edit-plan.js"
import { metadataBatchSchema, modelStepSchema, type ModelStep } from "./schemas/model-output.js"
import { compileStatisticLabels } from "./statistic-labels.js"
import { planningTools } from "./tools/planning.js"
import type { Turn } from "./turn-loop.js"
import { outsideTarget, targetQuestion } from "./targeted-edit.js"
import { recoverTurn } from "./turn-recovery.js"
import { questionIssue } from "./turn-questions.js"

type RequiredCall = { tool: string; mode?: string } | { tools: ToolSet }

// Leave time to revalidate an accepted draft even if the optional final
// explanation stalls. The caller's original deadline and cancellation still win.
const SUMMARY_TIMEOUT_MS = 4_000
const DELIVERY_RESERVE_MS = 5_000

function summarySignal(turn: Turn) {
    const remaining = Math.floor(turn.deadline - performance.now()) - DELIVERY_RESERVE_MS
    if (remaining <= 0) throw aiFailure("ai_timeout")
    return AbortSignal.any([turn.signal, AbortSignal.timeout(Math.min(remaining, SUMMARY_TIMEOUT_MS))])
}

export async function nextStep(turn: Turn, prompt: object,
    planning?: "plan" | "labels", required?: RequiredCall) {
    const span = modelSpan(turn.options.record, planning ?? "step", prompt)
    let summary: AbortSignal | undefined
    try {
        if (turn.candidates.accepted) summary = summarySignal(turn)
        const step = await readStep(summary ? { ...turn, signal: summary } : turn, prompt, span, planning, required)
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

async function readStep({ model, tools, signal, check, budget, transformPlan, candidates }: Turn, prompt: object, span: ReturnType<typeof modelSpan>,
    planning?: "plan" | "labels", required?: RequiredCall) {
    budget.begin(prompt)
    const send = planning && model.planEdit ? model.planEdit.bind(model) : model.request.bind(model)
    const raw = await waitForGeneration(() => send(structuredClone(prompt), {
        signal,
        tools: planning ? planningTools(planning, !!transformPlan)
            : required && "tools" in required ? required.tools
            : candidates.accepted ? {} : tools.forStep(required?.tool, required?.mode, candidates.editPlan),
        onTokens: span.onTokens, onDispatch: span.sent,
        beforeSend(bytes) {
            signal.throwIfAborted()
            check()
            budget.reserve(bytes)
        },
    }), signal)
    check()
    const batch = metadataBatchSchema.safeParse(raw)
    if (batch.success) {
        if (planning || required && !("tools" in required && ("reuse" in prompt && prompt.reuse || "knownEmptyRules" in prompt))) throw aiFailure("ai_invalid_tool_call")
        return { ...batch.data, calls: batch.data.calls.map(call => tools.resolve(call)) }
    }
    const step = modelStepSchema.safeParse(raw)
    if (!step.success || ((planning || Object.hasOwn(tools.tools, "describe_workspace")) && step.data.kind === "finish" &&
        step.data.blocks.filter((item) => item.kind === "question").length > 1)) {
        throw aiFailure("ai_invalid_response")
    }
    if (step.data.kind === "call" && !tools.withinInput(step.data.args)) budget.stop("input")
    return !planning && (!required || ("reuse" in prompt && prompt.reuse || "knownEmptyRules" in prompt)) && step.data.kind === "call" ? tools.resolve(step.data) : step.data
}

function malformedModelStep(error: unknown) {
    return error instanceof ServiceError && (error.reason === "ai_invalid_response" || error.reason === "ai_invalid_tool_call")
}

function parsePlan(step: Awaited<ReturnType<typeof nextStep>>) {
    const question = step.kind === "finish" && step.blocks.length === 1 && step.blocks[0]?.kind === "question"
        ? step.blocks[0].text : undefined
    const args = question ? { actions: [{ kind: "clarify", question }] }
        : step.kind === "call" && step.tool === "plan_workspace" ? step.args : undefined
    return editPlanSchema.safeParse(args)
}

// A mistaken table/axis target must not silently leave an active child edit.
function respectsFocus(plan: EditPlan, owner?: string) {
    return !owner || plan.leaveSubview || plan.actions.every(action =>
        action.kind === "clarify" || action.kind === "unsupported" ||
        (action.kind === "subview" || action.kind === "tableColumns" && action.part === "subview") &&
            action.targetId === owner)
}

function fallbackPlan(turn: Turn, wrongScope: boolean, slots: boolean): EditPlan | { blocked: AssistantBlock } {
    turn.options.record?.({ kind: "decision", reason: wrongScope ? "target" : "missing_edit" })
    if (wrongScope) return { actions: [{ kind: "clarify", question: "要继续修改刚才的明细表，还是切换到页面上的其他组件？" }] }
    if (slots) turn.candidates.displayQuestion = {}
    return { blocked: { kind: "question", blocked: "missing_edit", options: [],
        text: "助手未能生成与本次要求匹配的编辑计划，原工作台已保留。可以继续本页对话。" } }
}

async function resolvePlan(turn: Turn, prompt: object): Promise<EditPlan | { transform: unknown } | { blocked: AssistantBlock }> {
    let slots = "invalidPlan" in prompt && prompt.invalidPlan === "display_slots"
    let wrongScope = false
    let clarification: string | undefined
    let conflict: string | undefined
    let invalid: Feedback[] | undefined
    let privateScript = false
    for (let retry = false; !retry || (!turn.budget.stalled() && turn.budget.correct()); retry = true) {
        try {
            if (retry) turn.options.record?.({ kind: "decision", reason: "retry" })
            const issue = wrongScope ? "subview_scope" : slots ? "display_slots" : conflict ?? clarification ?? true
            const step = await nextStep(turn, retry ? { ...prompt, invalidPlan: issue, validation: invalid } : prompt, "plan")
            await turn.scope.assertStructureCurrent(turn.signal)
            turn.check()
            if (privateScript && (step.kind !== "call" || step.tool !== "plan_transform")) break
            if (step.kind === "call" && step.tool === "plan_transform") {
                privateScript = true
                if (conflict || slots) break
                if (turn.focusedOwner && step.args.leaveSubview !== true) {
                    wrongScope = true
                    continue
                }
                if (!turn.transformPlan) throw aiFailure("ai_invalid_tool_call")
                invalid = turn.transformPlan.validate(step.args)
                if (invalid) continue
                return { transform: step.args }
            }
            const parsed = parsePlan(step)
            if (!parsed.success) {
                invalid = schemaFeedback(parsed.error)
                continue
            }
            const plan = parsed.data
            const kind = plan.actions[0]?.kind
            if (!respectsFocus(plan, turn.focusedOwner)) {
                wrongScope = true
                continue
            }
            conflict = turn.candidates.planConflict(plan)?.reason
            if (conflict) {
                invalid = [{ code: conflict, path: ["actions"], reason: "目标不支持所选操作。请根据当前可用组件和能力修正计划。" }]
                continue
            }
            const first = plan.actions[0]
            if (first?.kind === "clarify" && !first.incomplete && !turn.pendingDisplay) {
                clarification = questionIssue(first.question, prompt)
                if (clarification) continue
            }
            if (slots && kind !== "displayRule" && kind !== "clarify") break
            if (!turn.pendingDisplay && first?.kind === "clarify" && (slots || first.incomplete === "displayRule")) {
                slots = true
                turn.candidates.displayQuestion = {}
                if (!retry) continue
            }
            if (kind === "clarify") turn.options.record?.({ kind: "decision", reason: "model_question" })
            return plan
        } catch (error) {
            if (!malformedModelStep(error)) throw error
            invalid = rejectionFeedback(error) ?? [{ code: "invalid_plan", path: [], reason: "请提交一个符合工具协议的完整计划。" }]
            await turn.scope.assertStructureCurrent(turn.signal)
            turn.check()
        }
    }
    if (privateScript) return { blocked: { kind: "question", privateContext: true, options: [],
        text: "展示脚本的目标引用或参数未通过检查，未生成脚本，原工作台已保留。" } }
    return fallbackPlan(turn, wrongScope, slots)
}

async function resolveLabels<T>(turn: Turn, prompt: object, compile: (raw: unknown) => T | undefined) {
    for (let retry = false; !retry || (!turn.budget.stalled() && turn.budget.correct()); retry = true) {
        if (retry) {
            turn.usage.repair = "attempted"
            turn.options.record?.({ kind: "decision", reason: "repair" })
        }
        try {
            const decision = await nextStep(turn, retry
                ? { ...prompt, repair: "请核对引用，按原任务的语言和范围提供名称，使用有效的 ref，不能重复或新增引用。" }
                : prompt, "labels")
            await turn.scope.assertStructureCurrent(turn.signal)
            turn.check()
            if (decision.kind !== "call" || decision.tool !== "name_fields") continue
            const compiled = compile(decision.args)
            // A corrected name list is still pending until the proposed document passes validation.
            if (compiled) return compiled
        } catch (error) {
            if (!malformedModelStep(error)) throw error
            await turn.scope.assertStructureCurrent(turn.signal)
            turn.check()
        }
    }
}

export async function prepareTurn(turn: Turn, validation?: Feedback[]): Promise<{ blocks: AssistantBlock[] } | { editPlan?: EditPlan; pending: ModelStep[] }> {
    if (!turn.planning) return { pending: [] }
    turn.check()
    turn.options.onStage?.("model")
    return preparePlan(turn, validation ? { ...turn.planning, validation } : turn.planning)
}

async function preparePlan(turn: Turn, prompt: object): Promise<{ blocks: AssistantBlock[] } | { editPlan?: EditPlan; pending: ModelStep[] }> {
    const { check, candidates, options: { onStage }, signal, scope } = turn
    const plan = await resolvePlan(turn, prompt)
    if ("blocked" in plan) return { blocks: [plan.blocked] }
    if ("transform" in plan) {
        if (!turn.transformPlan) throw aiFailure("ai_invalid_tool_call")
        try {
            const result = await turn.transformPlan.propose(plan.transform)
            onStage?.("delivery")
            check()
            return { blocks: [result] }
        } catch (error) {
            return { blocks: await recoverTurn(turn, error, "script") }
        }
    }
    if (turn.targetId && outsideTarget(plan, turn.targetId)) {
        turn.options.record?.({ kind: "decision", reason: "target" })
        return { blocks: [targetQuestion()] }
    }
    candidates.task.continueAs(plan.continuation)
    let editPlan = plan
    if (turn.pendingDisplay?.partial && editPlan.actions[0]?.kind === "clarify") {
        candidates.displayQuestion = { partial: turn.pendingDisplay.partial }
    }
    if (editPlan.actions[0]?.kind === "displayRule") {
        const validation = candidates.displayFeedback(editPlan, turn.displayRefs ?? new Map(), turn.pendingDisplay)
        if (validation && !turn.budget.stalled() && turn.budget.correct()) {
            turn.options.record?.({ kind: "decision", reason: "retry" })
            return preparePlan(turn, { ...turn.planning, invalidPlan: "display_slots", validation })
        }
    }
    const privateView = editPlan.actions.some(a => a.kind === "subview" || a.kind === "tableColumns")
    const removingAction = editPlan.actions.some((action) => action.kind === "removeAction")
    if (privateView || removingAction || editPlan.actions.some((action) => action.kind === "displayRule")) {
        onStage?.("validation")
        const result = privateView ? await candidates.editScopedBlock(editPlan, (prompt, compile) => resolveLabels(turn, prompt, compile))
            : removingAction ? candidates.removeAction(editPlan)
            : candidates.displayEdit(editPlan, turn.displayRefs ?? new Map(), turn.pendingDisplay)
        onStage?.("delivery")
        await scope.assertStructureCurrent(signal)
        check()
        return { blocks: [result] }
    }
    const prepared = candidates.preparePlan(editPlan)
    if (candidates.remainingPlan) editPlan = candidates.remainingPlan
    const compiled = prepared?.kind === "labels"
        ? await resolveLabels(turn, prepared.prompt, raw => compileStatisticLabels(prepared, raw)) ??
            { kind: "question" as const, text: "未能匹配统计字段和显示名，原工作台已保留。请指定要先调整的图表或指标卡。", options: [] }
        : prepared
    if (compiled?.kind === "question" && !editPlan.actions.some(a => a.kind === "clarify") && !compiled.options?.length &&
        !turn.budget.stalled() && turn.budget.correct()) {
        await scope.assertStructureCurrent(signal)
        check()
        turn.options.record?.({ kind: "decision", reason: "retry" })
        const validation = candidates.planFeedback(editPlan)
        return preparePlan(turn, { ...turn.planning, invalidPlan: "invalid_action", validation })
    }
    if (compiled?.kind === "question" || compiled?.kind === "text") return { blocks: [compiled] }
    turn.budget.advanced()
    return { editPlan, pending: compiled ? [compiled] : [] }
}
