import { recordProgress, reportIssues, stagedContext } from "./task-delivery.js"
import { deliveryContext } from "./delivery-goal.js"
import { reviewPolicy } from "./delivery-checklist.js"
import { initialDirectory } from "./turn-context.js"
import { checkDatasetBatch } from "./step-context.js"
import { modelAttempt } from "./model-decision.js"
import { replanSchema } from "./schemas/workspace-tool-input.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { aiFailure } from "./failure.js"
import { rejectedInput, rejectionFeedback, parseToolInput } from "./validation-feedback.js"
import type { ModelStep } from "./schemas/model-output.js"
import { nextStep } from "./turn-planning.js"
import { isReadTool, metadataRead } from "./turn-reads.js"
import { checkDelivery, invalidDecision, optionalSummaryFailed, recoverCheckpoint } from "./turn-recovery.js"
import { rejectDecision } from "./turn-repair.js"
import { isSqlTool } from "./tools/propose-sql.js"
import { recoveryReportIssues, recoveryStep } from "./workspace-recovery.js"
import { stageProgressIssues } from "./workspace-stage.js"
import { attemptKey } from "./turn-progress.js"
import { correctionTools } from "./proposal-store.js"
import type { Call, Progress, Turn } from "./turn-state.js"

async function recall(turn: Turn, progress: Progress, call: Call, prompt: object) {
    await checkDelivery(turn)
    const room = Math.min(turn.budget.planBytes, turn.budget.remainingInputBytes) -
        Buffer.byteLength(JSON.stringify({ ...prompt, results: [] }))
    if (!progress.results.recall(call.args, room) && !turn.budget.progress.duplicate()) throw aiFailure("ai_no_progress")
    turn.failures.resolveLookup(call.tool, progress)
    turn.options.record?.({ kind: "decision", reason: "reuse", tool: "recall_results", cached: true })
}

async function selectStep(turn: Turn, progress: Progress) {
    const { context, tools, budget, candidates } = turn
    const { editPlan, results, reads, onlySource, proposals } = progress
    const repair = proposals.active
    progress.decision = undefined
    const queued = progress.pending.shift()
    if (queued) return queued
    progress.batchIndex = undefined
    if (turn.recovery && !candidates.accepted) {
        await checkDelivery(turn)
        const { prompt, tools, allowRecall } = recoveryStep(turn, progress, turn.recovery)
        const step = await nextStep(turn, prompt, undefined, { tools, results, allowRecall, observe: raw => { progress.decision = raw } })
        if (step.kind === "metadata") throw aiFailure("ai_invalid_tool_call")
        if (step.kind === "call" && step.tool === "recall_results") {
            await recall(turn, progress, step, prompt)
            return
        }
        if (step.kind === "call" && step.tool === "propose_workspace") {
            if (attemptKey(step.args.candidate) === turn.recovery.rejected) throw aiFailure("ai_no_progress")
            if (step.args.checkpoint || step.args.followUp) throw rejectedInput([{ code: "invalid_input", path: [],
                reason: "分项处理后直接交付，省略 checkpoint 和 followUp。" }])
        }
        return step
    }
    const task = candidates.accepted ? undefined :
        candidates.task.guide(editPlan, (id, table) => !!reads.find(metadataRead("describe_dataset", { sourceId: id, tableName: table })),
            Math.min(budget.planBytes / 4, budget.limits.toolOutputBytes))
    const plan = editPlan
    const planning = !editPlan && !repair && !candidates.accepted && !turn.checkpoint && turn.planning
    // The explanation already lists the permitted keys. Object membership and
    // counters are for the repair store and diagnostics, not another wire copy.
    const validation = [...(turn.failures.validation ?? []), ...(repair?.validation ?? [])]
        .map(({ allowedProperties: _allowed, unknownCount: _count, ...feedback }) => feedback)
    const mapping = turn.inspections?.active
    const suggestedRepair = repair && !mapping && !turn.failures.validation?.length && budget.remainingRequests >= 2 &&
        tools.remainingCalls >= 2 ? proposals.reviewObjects() : undefined
    const prompt = {
        ...proposals.context(tools.remainingCalls > 0),
        ...(suggestedRepair && { suggestedRepair,
            correction: "本步仅判断能否保留原提案。当前报错均为未声明的多余属性。objects 的 retained 会保留你提交的原值，其余位置不变。若这些设置可以表达原需求，调用 repair_proposal，参数使用 suggestedRepair。系统会重新校验整份草稿。若会丢失必要设置或还需查证，调用 replan 重新规划。" }),
        ...context, ...planning, ...(progress.invalidPlan && { invalidPlan: progress.invalidPlan }), ...(validation.length && { validation }), ...(task && { task }), ...(plan && { editPlan: plan }),
        ...(candidates.remainingPlan && { remainingOperationsOnly: true }),
        ...stagedContext(turn), results: results.observations(),
        ...deliveryContext(turn),
        ...(turn.review && { revisionRequested: turn.review.instruction }),
        ...(turn.inspected?.size && { inspected: Array.from(turn.inspected, ([targetRef, mapped]) => ({ targetRef, mapped })),
            nextAfterMapping: suggestedRepair ? undefined : "这些字段已有本轮探测结果，禁止重复探测。mapped=true 的列新建时直接投影，编辑用 propose_workspace 提交 operations，table.columns 的列只填 field 与 format=dictionary。其他配置一起提交。受限项请说明限制。" }),
    }

    if (mapping) await checkDelivery(turn)
    const staged = turn.checkpoint && !candidates.accepted ? Object.fromEntries(Object.entries(tools.forStep(editPlan))
        .filter(([name]) => isReadTool(name) || ["propose_workspace", "update_task_progress", "replan", "validate_query"].includes(name) ||
            name === "inspect_field" && (turn.inspections?.creation || (turn.delivery?.requirements.length ?? 0) > 1))) : undefined
    const offered = repair && Object.fromEntries(Object.entries(staged ?? tools.forStep(editPlan))
        .filter(([name]) => name === "replan" || !suggestedRepair && (isReadTool(name) || name === repair.original.tool ||
            (isSqlTool(repair.original.tool) && isSqlTool(name)))))
    let available = mapping ? { apply_field_dictionary: tools.tools.apply_field_dictionary! } :
        offered ? { ...offered, ...((repair?.editable.length || repair?.objects.length) && correctionTools) } : staged
    if (reads.observed && reads.repeatedHelp && budget.progress.lastChanceToAdvance && !mapping && !repair && !candidates.accepted) {
        // All earlier help pages remain in results. Prevent another identical help
        // loop while keeping discovery of missing evidence and proposals available.
        available = { ...(available ?? tools.forStep(editPlan)) }
        delete available.list_workspace_capabilities
    }
    const contextForStep = {
        ...prompt,
        ...reads.prompt(budget, tools.remainingCalls, !!candidates.accepted, suggestedRepair ? "objects" : validation.length > 0,
            reviewPolicy(turn).reserve),
    }
    const directory = !reads.observed && !contextForStep.results.length && tools.remainingCalls && initialDirectory(turn, contextForStep)
    const decision = await nextStep(turn, directory ? { ...contextForStep, directory } : contextForStep, planning && !mapping ? "plan" : undefined, {
        tools: !tools.remainingCalls ? {} : available,
        results: !mapping && !turn.privateTask && !turn.privateContext ? results : undefined,
        observe: raw => { progress.decision = raw },
    })
    if (mapping && decision.kind !== "call") throw rejectedInput([{ code: "missing_edit", path: ["mappings"],
        reason: "已取得值引用，请用 apply_field_dictionary 按 ref 提交映射。不要输出原值。" }])
    if (candidates.accepted && decision.kind !== "finish") throw aiFailure("ai_invalid_tool_call")
    const pageRoom = () => Math.min(budget.planBytes, budget.remainingInputBytes) -
        Buffer.byteLength(JSON.stringify({ ...contextForStep, results: [] }))
    if (decision.kind === "call") {
        if (decision.tool === "recall_results") {
            await recall(turn, progress, decision, contextForStep)
            return
        }
        if (decision.tool === "repair_proposal") return tools.resolve(proposals.apply(decision.args))
        if (planning && (decision.tool === "plan_workspace" || (turn.transformPlan && decision.tool === "plan_transform"))) return decision
        if (decision.tool === "replan") {
            const parsed = parseToolInput(replanSchema, decision.args)
            if (!parsed.success) throw rejectedInput(parsed.validation)
            return decision
        }
        if (!Object.hasOwn(tools.tools, decision.tool)) throw aiFailure("ai_invalid_tool_call")
        // Raw envelopes must pass the same read checks as a batch before execution.
        if (isReadTool(decision.tool)) metadataRead(decision.tool, decision.args, onlySource)
    }
    if (decision.kind !== "metadata") return decision
    if (decision.calls.some(({ tool }) => !Object.hasOwn(tools.tools, tool))) throw aiFailure("ai_invalid_tool_call")
    const pending = reads.pending(decision.calls, onlySource)
    checkDatasetBatch(turn, pending, pageRoom())
    progress.batchIndex = new Map(decision.calls.map((call, i) => [call, i]))
    progress.pending = pending
    return pending.shift()!
}

// A correction may reuse the rejected model proposal, never a driver error or a runtime record.
export async function decide(turn: Turn, progress: Progress): Promise<Call | AssistantBlock[] | undefined> {
    try {
        const step = await selectStep(turn, progress)
        if (!step) return
        if (step.kind !== "finish") return step
        return await finishTurn(turn, progress, step)
    } catch (error) {
        if (turn.candidates.accepted && optionalSummaryFailed(error)) return deliverDraft(turn)
        if (!invalidDecision(error)) throw error
        await checkDelivery(turn)
        if (!turn.tools.remainingCalls) turn.budget.stop("tools")
        const failure = error instanceof Error && "reason" in error ? error.reason : undefined
        const validation = rejectionFeedback(error) ?? [failure === "ai_invalid_reference" ?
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
    if (turn.recovery && turn.checkpoint && !step.taskProgress) return recoverCheckpoint(turn)
    if (step.taskProgress) {
        if (!turn.tools.tools.update_task_progress) throw aiFailure("ai_invalid_tool_call")
        const issues = reportIssues(turn, step.taskProgress, draft)
        if (!candidates.accepted && turn.checkpoint?.stage) {
            issues.push(...stageProgressIssues(turn, turn.checkpoint.stage, step.taskProgress))
        }
        if (turn.recovery) issues.push(...recoveryReportIssues(turn, step.taskProgress, !!draft))
        if (issues.length) throw rejectedInput(issues)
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
