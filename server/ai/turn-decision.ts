import { recordProgress, reportIssues, stagedContext } from "./task-delivery.js"
import { checkDestination, deliveryContext } from "./delivery-goal.js"
import { reviewPolicy } from "./delivery-checklist.js"
import { initialDirectory } from "./turn-context.js"
import { privateDecision } from "./turn-privacy.js"
import { checkDatasetBatch } from "./step-context.js"
import { modelAttempt } from "./model-decision.js"
import { replanSchema } from "./schemas/workspace-tool-input.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { aiFailure } from "./failure.js"
import { rejectedInput, rejectionFeedback, parseToolInput } from "./validation-feedback.js"
import type { ModelStep } from "./schemas/model-output.js"
import { nextStep } from "./turn-planning.js"
import { metadataRead } from "./turn-reads.js"
import { checkDelivery, invalidDecision, missingMapping, optionalSummaryFailed, recoverCheckpoint } from "./turn-recovery.js"
import { rejectDecision } from "./turn-repair.js"
import { resolveStepTools } from "./step-tools.js"
import { recoveryContext, recoveryReportIssues } from "./workspace-recovery.js"
import { stageProgressIssues } from "./workspace-stage.js"
import type { Call, Progress, Turn } from "./turn-state.js"

async function recall(turn: Turn, progress: Progress, call: Call) {
    await checkDelivery(turn)
    const allowed = turn.budget.progress.read(progress.results.recall(call.args, turn.tools.readRoom))
    const decisions = turn.usage.readDecisions ??= []
    decisions.push({ tool: "recall_results", action: allowed ? "reuse" : "stalled", detail: "same_request", cached: true })
    turn.options.record?.({ kind: "decision", reason: allowed ? "reuse" : "no_progress",
        tool: "recall_results", cached: true, detail: "same_request" })
    if (!allowed) throw aiFailure("ai_no_progress")
    turn.failures.resolveLookup(call.tool, progress)
}

function queueReads(turn: Turn, progress: Progress, step: { calls: Call[] }) {
    if (step.calls.some(({ tool }) => !Object.hasOwn(turn.tools.tools, tool))) throw aiFailure("ai_invalid_tool_call")
    const pending = progress.reads.pending(step.calls, progress.onlySource)
    const available = turn.tools.remainingCalls
    if (pending.length > available && pending.filter(({ tool, args }) =>
        !progress.reads.find(metadataRead(tool, args, progress.onlySource))).length > available) throw rejectedInput([{
        code: "too_big", path: ["calls"], reason: "本批新增读取超过剩余工具次数，整批未执行。请复用已核实资料或减少本批读取。",
    }])
    checkDatasetBatch(turn, pending, progress)
    progress.batchIndex = new Map(step.calls.map((call, i) => [call, i]))
    progress.pending = pending
}

async function selectStep(turn: Turn, progress: Progress) {
    const { context, tools, budget, candidates } = turn
    const { editPlan, results, reads, proposals } = progress
    const repair = proposals.active
    progress.decision = undefined
    const queued = progress.pending.shift()
    if (queued) return queued
    progress.batchIndex = undefined
    // Never send values to a request that cannot perform the private mapping.
    if (!tools.remainingCalls && turn.inspections?.active) budget.stop("tools")
    // A rejected proposal cannot be completed with a final text response.
    // Spend the remaining decision on its isolated explanation only.
    if (!tools.remainingCalls && repair && turn.delivery && turn.delivery.goal !== "answer" &&
        !candidates.accepted && !turn.checkpoint) budget.stop("tools")
    const task = candidates.accepted ? undefined :
        candidates.task.guide(editPlan, (id, table) => !!reads.find(metadataRead("describe_dataset", { sourceId: id, tableName: table })),
            Math.min(budget.planBytes / 4, budget.limits.toolOutputBytes))
    const plan = editPlan
    // The explanation already lists the permitted keys. Object membership and
    // counters are for the repair store and diagnostics, not another wire copy.
    const validation = [...(turn.failures.validation ?? []), ...(repair?.validation ?? [])]
        .map(({ allowedProperties: _allowed, unknownCount: _count, ...feedback }) => feedback)
    const mapping = turn.inspections?.active
    const suggestedRepair = repair && !mapping && !turn.failures.validation?.length && budget.remainingRequests >= 2 &&
        tools.remainingCalls >= 2 ? proposals.reviewObjects() : undefined
    const { planning, offered, targets } = resolveStepTools(turn, progress)
    const prompt = {
        ...proposals.context(tools.remainingCalls > 0),
        ...(suggestedRepair && offered.repair_proposal && { suggestedRepair,
            correction: "若保留已声明属性足以表达需求，可用 repair_proposal 提交 suggestedRepair。也可补查资料、完整重提或换方案。所有提案都会重新校验。" }),
        ...(turn.checkpoint && turn.transformPlan && {
            scriptContinuation: "脚本试运行绑定编辑版本。需要脚本时在累计提案 targets 标明 check=transform 和目标字段，保留已完成操作，待新版本确认后再生成脚本。",
        }),
        ...context, ...planning, ...targets, ...(progress.invalidPlan && { invalidPlan: progress.invalidPlan }), ...(validation.length && { validation }), ...(task && { task }), ...(plan && { editPlan: plan }),
        ...(candidates.remainingPlan && { remainingOperationsOnly: true }),
        ...stagedContext(turn), results: results.observations(),
        ...deliveryContext(turn),
        ...(!mapping && !candidates.accepted && recoveryContext(turn, validation)),
        ...(turn.review && { revisionRequested: turn.review.instruction }),
        ...turn.inspections?.progress,
    }

    if (mapping || turn.recovery) await checkDelivery(turn)
    const contextForStep = {
        ...prompt,
        ...reads.prompt(budget, tools.remainingCalls, !!candidates.accepted, validation.length > 0,
            reviewPolicy(turn).reserve),
    }
    const directory = !reads.observed && !contextForStep.results.length && tools.remainingCalls && initialDirectory(turn, contextForStep)
    const decision = await nextStep(turn, directory ? { ...contextForStep, directory } : contextForStep, planning && !mapping ? "plan" : undefined, {
        tools: offered,
        results: !privateDecision(turn) ? results : undefined,
        queueReads: calls => queueReads(turn, progress, { calls }),
        observe: raw => { progress.decision = raw },
    })
    if (mapping && decision.kind !== "call") throw rejectedInput([missingMapping()])
    if (candidates.accepted && decision.kind !== "finish") throw aiFailure("ai_invalid_tool_call")
    if (decision.kind === "call") {
        if (decision.tool === "recall_results") {
            await recall(turn, progress, decision)
            return
        }
        if (decision.tool === "repair_proposal") {
            const corrected = tools.resolve(proposals.apply(decision.args))
            checkDestination(turn, corrected)
            return corrected
        }
        if (decision.tool === "plan_workspace" || decision.tool === "plan_transform") return decision
        if (decision.tool === "replan") {
            const parsed = parseToolInput(replanSchema, decision.args)
            if (!parsed.success) throw rejectedInput(parsed.validation)
            return decision
        }
        if (!Object.hasOwn(tools.tools, decision.tool)) throw aiFailure("ai_invalid_tool_call")
    }
    return decision.kind === "metadata" ? progress.pending.shift() : decision
}

// A correction may reuse the rejected model proposal, never a driver error or a runtime record.
export async function decide(turn: Turn, progress: Progress): Promise<Call | AssistantBlock[] | undefined> {
    try {
        const step = await selectStep(turn, progress)
        if (!step) return
        if (step.kind !== "finish") return step
        return await finishTurn(turn, progress, step)
    } catch (error) {
        if (turn.candidates.accepted && optionalSummaryFailed(error, turn)) return deliverDraft(turn)
        if (!invalidDecision(error)) throw error
        await checkDelivery(turn)
        if (!turn.tools.remainingCalls) turn.budget.stop("tools")
        const failure = error instanceof Error && "reason" in error ? error.reason : undefined
        const rejection = rejectionFeedback(error)
        const validation = turn.inspections?.active && rejection?.[0]?.code === "unavailable_finish"
            ? [missingMapping()] : rejection ?? [failure === "ai_invalid_reference" ?
            { code: "invalid_reference", path: ["blocks"], reason: "只引用 results 中可用的 ref，核对类型、行号与重复引用。" }
            : { code: "invalid_step", path: [], reason: "上一步没有执行。只调用本次提供的工具并遵守参数契约。" }]
        rejectDecision(turn, progress, validation, progress.decision ?? modelAttempt(error) ?? "invalid_envelope")
    }
}

export async function deliverDraft(turn: Turn) {
    turn.options.onStage?.("delivery")
    await checkDelivery(turn)
    if (!turn.candidates.accepted) throw aiFailure("ai_invalid_reference")
    turn.options.record?.({ kind: "decision", reason: "draft_only" })
    return [turn.candidates.accepted]
}

async function finishTurn(turn: Turn, progress: Progress,
    step: Extract<ModelStep, { kind: "finish" }>): Promise<AssistantBlock[]> {
    const { editPlan, results, proposals, reads } = progress
    const { scope, signal, check, candidates, options: { onStage } } = turn
    onStage?.("delivery")
    await scope.assertStructureCurrent(signal)
    check()
    const question = step.blocks.find(block => block.kind === "question")
    const explanation = step.blocks.some(block => block.kind === "explanation")
    const planned = editPlan && editPlan.actions[0]?.kind !== "other"
    const draft = candidates.accepted ?? turn.checkpoint?.draft
    if (!candidates.accepted && turn.recovery && turn.checkpoint && !step.taskProgress) return recoverCheckpoint(turn)
    if (step.taskProgress) {
        if (!turn.tools.tools.update_task_progress) throw aiFailure("ai_invalid_tool_call")
        const issues = reportIssues(turn, step.taskProgress, draft)
        if (!candidates.accepted && turn.checkpoint?.stage) {
            issues.push(...stageProgressIssues(turn, turn.checkpoint.stage, step.taskProgress))
        }
        if (turn.recovery) issues.push(...recoveryReportIssues(turn, step.taskProgress))
        if (issues.length) {
            // A bad optional summary cannot reopen a finished recovery or
            // discard the last verified draft and its unresolved items.
            if (!candidates.accepted && turn.recovery && turn.checkpoint) return recoverCheckpoint(turn)
            throw rejectedInput(issues)
        }
    }
    const pending = !draft && (planned || proposals.active || progress.invalidPlan ||
        proposals.hasPrevious || reads.validated || turn.privateTask || turn.deliveryRequired)
    if (pending && !question && !explanation && planned) {
        turn.options.record?.({ kind: "decision", reason: "missing_edit" })
        // A success claim without an applicable edit is a missing step. Reuse
        // the turn's correction allowance before asking the user to intervene.
        throw rejectedInput([{ code: "missing_edit", path: ["blocks"], tool: "finish_turn",
            reason: "尚未提交可用的修改。可提交操作，或用 explanation 说明未完成原因。" }])
    }
    if (pending && !question && !explanation) {
        const reason = (reads.validated ? "预检没有执行查询或写入。" : "尚未提交通过校验的方案。") +
            "可提交正式提案、询问缺少的业务选择，或用 explanation 如实说明情况。"
        throw rejectedInput([{ code: "missing_proposal", path: ["blocks"], tool: "finish_turn", reason }])
    }
    // The draft is always server-owned. Keep a checked explanation alongside it,
    // even when the model omitted the reference in an optional summary.
    const selected = pending || explanation ? step.blocks.filter(b => b.kind !== "text") : step.blocks
    const blocks = results.deliver(selected, draft)
    if (step.taskProgress) recordProgress(turn, step.taskProgress, "finish")
    if (question) {
        turn.options.record?.({ kind: "decision", reason: "model_question" })
    }
    for (const block of blocks) {
        if (block.kind === "text" || block.kind === "question") {
            block.modelText = true
            if (turn.privateTask || turn.privateContext) block.privateContext = true
            if (explanation && !question && !draft) {
                block.blocked = proposals.active || progress.invalidPlan ? "validation" : planned ? "missing_edit" : "missing_step"
                turn.options.record?.({ kind: "decision", reason: block.blocked })
            }
        }
    }
    return blocks
}
