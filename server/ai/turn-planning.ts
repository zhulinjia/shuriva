import type { ToolSet } from "ai"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { ServiceError } from "../errors.js"
import type { Candidates } from "./candidates.js"
import { aiFailure, waitForGeneration } from "./failure.js"
import { modelSpan } from "./trace-events.js"
import { MAX_PROMPT_BYTES, reserveModelSend } from "./model-budget.js"
import { editPlanSchema, type EditPlan } from "./schemas/edit-plan.js"
import { metadataBatchSchema, modelStepSchema, type ModelStep } from "./schemas/model-output.js"
import { compileStatisticLabels } from "./statistic-labels.js"
import { planningTools } from "./tools/planning.js"
import type { Turn } from "./turn-loop.js"
import { outsideTarget, targetQuestion } from "./targeted-edit.js"
import { questionIssue } from "./turn-questions.js"

type RequiredCall = { tool: string; mode?: string } | { tools: ToolSet }

export async function nextStep(turn: Turn, prompt: object,
    planning?: "plan" | "labels", required?: RequiredCall) {
    const span = modelSpan(turn.options.record, planning ?? "step", prompt)
    try {
        const step = await readStep(turn, prompt, span, planning, required)
        if (step.kind === "finish") span.end(step.blocks.some(b => b.kind === "question") ? "question" : "finish")
        else if (step.kind === "call") span.end("call", step.tool)
        else span.end("metadata")
        return step
    } catch (error) {
        span.end(malformedModelStep(error) ? "invalid" : "error")
        throw error
    }
}

async function readStep({ model, tools, signal, check, usage, transformPlan, candidates }: Turn, prompt: object, span: ReturnType<typeof modelSpan>,
    planning?: "plan" | "labels", required?: RequiredCall) {
    if (Buffer.byteLength(JSON.stringify(prompt)) > MAX_PROMPT_BYTES) throw aiFailure("ai_context_too_large")
    const send = planning && model.planEdit ? model.planEdit.bind(model) : model.request.bind(model)
    const raw = await waitForGeneration(() => send(structuredClone(prompt), {
        signal,
        tools: planning ? planningTools(planning, !!transformPlan)
            : required && "tools" in required ? required.tools
            : candidates.accepted?.mode === "create" ? {} : tools.forStep(required?.tool, required?.mode),
        requireCall: !!required, onTokens: span.onTokens, onDispatch: span.sent,
        beforeSend(bytes) {
            check()
            reserveModelSend(usage, bytes)
        },
    }), signal)
    check()
    const batch = metadataBatchSchema.safeParse(raw)
    if (batch.success) {
        if (planning || required) throw aiFailure("ai_invalid_tool_call")
        return { ...batch.data, calls: batch.data.calls.map(call => tools.resolve(call)) }
    }
    const step = modelStepSchema.safeParse(raw)
    if (!step.success || ((planning || Object.hasOwn(tools.tools, "describe_workspace")) && step.data.kind === "finish" &&
        step.data.blocks.filter((item) => item.kind === "question").length > 1)) {
        throw aiFailure("ai_invalid_response")
    }
    return !planning && !required && step.data.kind === "call" ? tools.resolve(step.data) : step.data
}

function malformedModelStep(error: unknown) {
    return error instanceof ServiceError && (error.reason === "ai_invalid_response" || error.reason === "ai_invalid_tool_call")
}

function parsePlan(step: Awaited<ReturnType<typeof nextStep>>) {
    const question = step.kind === "finish" && step.blocks.length === 1 && step.blocks[0]?.kind === "question"
        ? step.blocks[0].text : undefined
    const args = question ? { actions: [{ kind: "clarify", question }] }
        : step.kind === "call" && step.tool === "plan_workspace" ? step.args : undefined
    return editPlanSchema.safeParse(args).data
}

// A mistaken table/axis target must not silently leave an active child edit.
function respectsFocus(plan: EditPlan, owner?: string) {
    return !owner || plan.leaveSubview || plan.actions.every(action =>
        action.kind === "clarify" || action.kind === "unsupported" ||
        (action.kind === "subview" || action.kind === "tableColumns" && action.part === "subview") &&
            action.targetId === owner)
}

function resolvesConflict(plan: EditPlan, expected: NonNullable<ReturnType<Candidates["planConflict"]>>) {
    return plan.actions[0]?.kind === "clarify" || plan.actions.some(action => action.kind === "update" &&
        action.targetId === expected.targetId && action.aspect === expected.aspect)
}

function fallbackPlan(turn: Turn, wrongScope: boolean, slots: boolean): EditPlan {
    turn.options.record?.({ kind: "decision", reason: wrongScope ? "target" : "missing_edit" })
    if (wrongScope) return { actions: [{ kind: "clarify", question: "要继续修改刚才的明细表，还是切换到页面上的其他组件？" }] }
    if (slots) turn.candidates.displayQuestion = {}
    return { actions: [{ kind: "clarify", question: "未能确定可执行的修改，原工作台已保留。请确认希望调整的组件和效果。" }] }
}

async function resolvePlan(turn: Turn, prompt: object): Promise<EditPlan | { transform: unknown }> {
    let slots = false
    let wrongScope = false
    let clarification: string | undefined
    let conflict: ReturnType<Candidates["planConflict"]>
    for (const retry of [false, true]) {
        try {
            if (retry) turn.options.record?.({ kind: "decision", reason: "retry" })
            const issue = wrongScope ? "subview_scope" : slots ? "display_slots" : conflict?.reason ?? clarification ?? true
            const step = await nextStep(turn, retry ? { ...prompt, invalidPlan: issue } : prompt, "plan")
            await turn.scope.assertStructureCurrent(turn.signal)
            turn.check()
            if (step.kind === "call" && step.tool === "plan_transform") {
                if (conflict || slots) break
                if (turn.focusedOwner && step.args.leaveSubview !== true) {
                    wrongScope = true
                    continue
                }
                if (!turn.transformPlan) throw aiFailure("ai_invalid_tool_call")
                return { transform: step.args }
            }
            const plan = parsePlan(step)
            if (!plan) continue
            const kind = plan.actions[0]?.kind
            if (!respectsFocus(plan, turn.focusedOwner)) {
                wrongScope = true
                continue
            }
            if (conflict && !resolvesConflict(plan, conflict)) break
            conflict = turn.candidates.planConflict(plan)
            if (conflict) {
                if (!retry) continue
                break
            }
            const first = plan.actions[0]
            if (first?.kind === "clarify" && !first.incomplete && !turn.pendingDisplay) {
                clarification = questionIssue(first.question, prompt)
                if (clarification) continue
            }
            if (slots && kind !== "displayRule" && kind !== "clarify") break
            if (!turn.pendingDisplay && first?.kind === "clarify" && (slots || first.incomplete === "displayRule")) {
                slots = true
                if (!retry) continue
                turn.candidates.displayQuestion = {}
            }
            if (kind === "clarify") turn.options.record?.({ kind: "decision", reason: "model_question" })
            return plan
        } catch (error) {
            if (!malformedModelStep(error)) throw error
            await turn.scope.assertStructureCurrent(turn.signal)
            turn.check()
        }
    }
    return fallbackPlan(turn, wrongScope, slots)
}

async function resolveLabels<T>(turn: Turn, prompt: object, compile: (raw: unknown) => T | undefined) {
    for (const retry of [false, true]) {
        if (retry) {
            turn.usage.repair = "attempted"
            turn.options.record?.({ kind: "decision", reason: "repair" })
        }
        try {
            const decision = await nextStep(turn, retry
                ? { ...prompt, repair: "请核对引用，中文翻译必须覆盖每个 ref，不能遗漏、重复或增加其他引用。" }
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

export async function prepareTurn(turn: Turn): Promise<{ blocks: AssistantBlock[] } | { editPlan?: EditPlan; pending: ModelStep[] }> {
    if (!turn.planning) return { pending: [] }
    const { check, candidates, options: { onStage }, signal, scope } = turn
    check()
    onStage?.("model")
    const plan = candidates.literalAnswer(turn.pendingDisplay) ?? await resolvePlan(turn, turn.planning)
    if ("transform" in plan) {
        if (!turn.transformPlan) throw aiFailure("ai_invalid_tool_call")
        const result = await turn.transformPlan.propose(plan.transform)
        onStage?.("delivery")
        check()
        return { blocks: [result] }
    }
    if (turn.targetId && outsideTarget(plan, turn.targetId)) {
        turn.options.record?.({ kind: "decision", reason: "target" })
        return { blocks: [targetQuestion()] }
    }
    let editPlan = plan
    if (turn.pendingDisplay?.partial && editPlan.actions[0]?.kind === "clarify") {
        candidates.displayQuestion = { partial: turn.pendingDisplay.partial }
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
    if (compiled?.kind === "question" || compiled?.kind === "text") return { blocks: [compiled] }
    return { editPlan, pending: compiled ? [compiled] : [] }
}
