import { markInterrupted, recordProgress, stagedContext, traceProgressIssue } from "./task-delivery.js"
import { submitProgress } from "./progress-submission.js"
import { decisionFeedback } from "./decision-feedback.js"
import type { BindingChange } from "./binding-correction.js"
import { checkDestination } from "./delivery-goal.js"
import { initialDirectory } from "./turn-context.js"
import { privateDecision } from "./turn-privacy.js"
import { checkDatasetBatch } from "./step-context.js"
import { modelAttempt } from "./model-decision.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { aiFailure } from "./failure.js"
import { rejectedInput, rejectionFeedback } from "./validation-feedback.js"
import { type ModelStep } from "./schemas/model-output.js"
import { nextStep } from "./turn-planning.js"
import { batchMode } from "./decision-capabilities.js"
import { metadataRead } from "./turn-reads.js"
import { checkDelivery, invalidDecision, memoryStallReason, missingMapping, optionalSummaryFailed, recoverCheckpoint } from "./turn-recovery.js"
import { rejectDecision } from "./turn-repair.js"
import { failedBatch } from "./turn-progress.js"
import { resolveStepTools } from "./step-tools.js"
import { continueLookup, recoveryContext } from "./workspace-recovery.js"
import { inspectProposal } from "./proposal-inspection.js"
import { checkWorkspace } from "./workspace-check.js"
import type { Call, Progress, Turn } from "./turn-state.js"

async function recall(turn: Turn, progress: Progress, call: Call) {
    const restored = progress.results.recall(call.args, turn.tools.readRoom)
    const allowed = continueLookup(turn, restored, "recall_results")
    const detail = restored ? "restored" : "same_request"
    const decisions = turn.usage.readDecisions ??= []
    decisions.push({ tool: "recall_results", action: allowed ? "reuse" : "stalled", detail, cached: true })
    turn.options.record?.({ kind: "decision", reason: allowed ? "reuse" : "no_progress",
        tool: "recall_results", cached: true, detail })
    if (!allowed) throw aiFailure("ai_no_progress")
    // Revalidate after the recovery decision, before any restored page is sent.
    await checkDelivery(turn)
    turn.failures.resolveLookup(call.tool, progress)
}

function queueReads(turn: Turn, progress: Progress, step: { calls: Call[] }) {
    if (step.calls.some(({ tool }) => !Object.hasOwn(turn.tools.tools, tool))) throw aiFailure("ai_invalid_tool_call")
    const calls = progress.reads.pending(step.calls, progress.onlySource)
    // The group with database I/O is admitted together. This is an execution
    // detail of a single model decision, independent of the order on the wire.
    const preflights = calls.filter(c => batchMode(c.tool) === "select")
    const pending = preflights.length ? [...calls.filter(c => batchMode(c.tool) !== "select"), ...preflights] : calls
    const available = turn.tools.remainingCalls
    if (pending.length > available && pending.filter(call => !progress.sql.prior(call) &&
        !progress.reads.find(metadataRead(call.tool, call.args, progress.onlySource))).length > available) throw rejectedInput([{
        code: "too_big", path: ["calls"], reason: "本批新增读取超过剩余工具次数，整批未执行。请复用已核实资料或减少本批读取。",
    }])
    const indices = new Map(step.calls.map((call, i) => [call, i]))
    // Reserve in dispatch order. Compile against evidence from prior decisions
    // before allowing any metadata in this batch to become visible.
    const problems = checkDatasetBatch(turn, pending, progress, indices)
    if (problems) {
        // A different sibling read cannot advance a failed preflight. Only
        // retain local identities of the normalized checks and their evidence.
        const failed = new Set(problems.map(issue => issue.callIndex))
        const checks = pending.filter(call => failed.has(indices.get(call)))
        for (const call of checks) if (call.tool === "validate_query") progress.sql.restrict(turn, call)
        progress.decision = failedBatch(turn, progress, checks)
        throw rejectedInput(problems)
    }
    progress.batchIndex = indices
    progress.pending = preflights.length ? pending.slice(0, pending.length - preflights.length + 1) : pending
    progress.batchChecks = preflights.length ? preflights : undefined
}

// Keep the last-chance guidance aligned with the actual finish check.
function pendingOutcome(turn: Turn, progress: Progress) {
    if (turn.candidates.accepted || turn.checkpoint) return
    if (progress.rejectedOperation || turn.privateTask || turn.deliveryRequired || progress.proposals.active?.original.tool === "validate_query") return "missing_proposal"
    // Unparsed proposals still have an attempt receipt, never an execution receipt.
    // A public read check may support an explicitly stated discussion.
    const submissions = turn.receipts.submissions
    if (submissions.some(s => s.tool !== "validate_query" || turn.privateContext || turn.preflight !== "select" || !s.passed))
        return "missing_proposal"
    if (submissions.length) return "preflight"
}

async function selectStep(turn: Turn, progress: Progress) {
    const { context, tools, budget, candidates } = turn
    const { results, reads, proposals } = progress
    const repair = proposals.active
    progress.decision = undefined
    const queued = progress.pending.shift()
    if (queued) return queued
    progress.batchIndex = undefined
    progress.batchChecks = undefined
    // Never send values to a request that cannot perform the private mapping.
    if (!tools.remainingCalls && turn.inspections?.active) budget.stop("tools")
    // A rejected proposal cannot be completed with a final text response.
    // Spend the remaining decision on its isolated explanation only.
    if (!tools.remainingCalls && repair && turn.delivery &&
        !candidates.accepted && !turn.checkpoint) budget.stop("tools")
    const mapping = turn.inspections?.active
    const { planning, offered } = resolveStepTools(turn, progress)
    const { feedback, inspection, validation } = decisionFeedback(turn, progress, !!offered.repair_proposal)
    const prompt = {
        ...(turn.checkpoint && turn.transformPlan && {
            scriptContinuation: "脚本试运行绑定编辑版本。需要脚本时在提案 pendingTransforms 标明目标组件和字段，保留已完成操作，待新版本确认后再生成脚本。",
        }),
        ...context, ...planning,
        ...stagedContext(turn), results: results.observations(),
        ...(!turn.privateContext && !privateDecision(turn) && turn.workingMemory?.context()),
        ...feedback,
        ...(!mapping && !candidates.accepted && recoveryContext(turn, validation)),
        ...turn.inspections?.progress,
    }

    if (mapping || turn.recovery || budget.progress.atFailureLimit || inspection) await checkDelivery(turn)
    const contextForStep = {
        ...prompt,
        ...reads.prompt(budget, tools.remainingCalls, {
            accepted: !!candidates.accepted, correcting: validation.length > 0,
            canDiscuss: !turn.checkpoint && !pendingOutcome(turn, progress),
        }),
    }
    const directory = !reads.observed && !contextForStep.results.length && tools.remainingCalls && initialDirectory(turn, contextForStep)
    const decision = await nextStep(turn, directory ? { ...contextForStep, directory } : contextForStep, undefined, {
        tools: offered, repairTool: repair?.original.tool,
        results: !privateDecision(turn) ? results : undefined,
        queueReads: calls => queueReads(turn, progress, { calls }),
        observe: raw => { progress.decision = raw },
    })
    if (decision.kind === "call") progress.corrections.admitted(decision.tool)
    if (decision.kind === "metadata") for (const call of decision.calls) progress.corrections.admitted(call.tool)
    if (mapping && decision.kind !== "call") throw rejectedInput([missingMapping()])
    if (candidates.accepted && decision.kind !== "finish") throw aiFailure("ai_invalid_tool_call")
    const calls = decision.kind === "metadata" ? decision.calls : decision.kind === "call" ? [decision] : []
    if (calls[0]?.tool === "inspect_proposal") {
        await inspectProposal(turn, progress, calls)
        return
    }
    if (decision.kind === "call") {
        if (decision.tool === "check_workspace") {
            await checkWorkspace(turn, progress, decision.args)
            turn.options.journal?.tool(turn, decision, { ok: true, data: progress.workspaceCheck })
            return
        }
        if (decision.tool === "organize_context") {
            if (!turn.workingMemory || turn.privateContext || privateDecision(turn)) throw aiFailure("ai_invalid_tool_call")
            turn.check()
            const changed = turn.workingMemory.organize(decision.args, results)
            turn.options.journal?.tool(turn, decision, { ok: true, data: { changed } })
            if (!changed && !turn.budget.progress.duplicate()) {
                if (!turn.failures.primary) turn.failures.rejectDecision([{
                    tool: decision.tool, code: "no_progress", path: [], reason: memoryStallReason,
                }], progress)
                throw aiFailure("ai_no_progress")
            }
            turn.failures.resolveLookup(decision.tool, progress)
            return
        }
        if (decision.tool === "recall_results") {
            await recall(turn, progress, decision)
            turn.options.journal?.tool(turn, decision, { ok: true, data: { refs: decision.args.refs } })
            return
        }
        if (decision.tool === "repair_proposal") {
            const changes: BindingChange[] = []
            const active = proposals.active
            if (!active) throw aiFailure("ai_invalid_tool_call")
            const patched = proposals.apply(decision.args, changes, turn)
            if (!tools.withinInput(patched.args)) turn.budget.stop("input")
            const corrected = tools.resolve(patched)
            checkDestination(turn, corrected)
            turn.options.journal?.repair(turn, active.original, patched, active.revision)
            turn.options.journal?.tool(turn, decision, { ok: true, data: { tool: corrected.tool, changes } })
            return corrected
        }
        if (decision.tool === "plan_transform") return decision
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
        if (turn.candidates.accepted && optionalSummaryFailed(error, turn)) {
            const issues = rejectionFeedback(error)
            if (issues) turn.options.journal?.diagnostic(turn, "summary", issues, "finish_turn")
            markInterrupted(turn)
            return deliverDraft(turn)
        }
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
    const { results, proposals, reads } = progress
    const { scope, signal, check, candidates, options: { onStage } } = turn
    onStage?.("delivery")
    await scope.assertStructureCurrent(signal)
    check()
    const question = step.blocks.find(block => block.kind === "question")
    const explanation = step.blocks.some(block => block.kind === "explanation")
    const draft = candidates.accepted ?? turn.checkpoint?.draft
    if (!candidates.accepted && turn.recovery && turn.checkpoint && !step.taskProgress) return recoverCheckpoint(turn)
    const update = step.taskProgress && submitProgress(turn, step.taskProgress, !candidates.accepted)
    if (update) {
        if (!turn.tools.tools.update_task_progress) throw aiFailure("ai_invalid_tool_call")
        const issues = update.validation ?? []
        if (issues.length) {
            if (candidates.accepted) traceProgressIssue(turn, "finish_turn", issues)
            // A bad optional summary cannot reopen a finished recovery or
            // discard the last verified draft and its unresolved items.
            if (!candidates.accepted && turn.recovery && turn.checkpoint) {
                turn.options.journal?.diagnostic(turn, "progress", issues, "finish_turn")
                return recoverCheckpoint(turn)
            }
            throw rejectedInput(issues)
        }
    }
    const pending = pendingOutcome(turn, progress)
    if (pending && !question && !explanation) {
        const reason = (reads.validated ? "预检没有执行查询或写入。" : "尚未提交通过校验的方案。") +
            "可提交正式提案、询问缺少的业务选择，或用 explanation 如实说明情况。"
        throw rejectedInput([{ code: "missing_proposal", path: ["blocks"], tool: "finish_turn", reason }])
    }
    // The draft is always server-owned. Keep a checked explanation alongside it,
    // even when the model omitted the reference in an optional summary.
    const selected = pending || explanation ? step.blocks.filter(b => b.kind !== "text") : step.blocks
    const blocks = results.deliver(selected, draft)
    if (update?.report) recordProgress(turn, update.report, "finish")
    if (draft && (explanation || question || !candidates.accepted && turn.checkpoint?.stage)) markInterrupted(turn)
    if (question) {
        turn.options.record?.({ kind: "decision", reason: "model_question" })
    }
    for (const block of blocks) {
        if (block.kind === "text" || block.kind === "question") {
            block.modelText = true
            if (turn.privateTask || turn.privateContext) block.privateContext = true
            if (pending === "preflight") {
                if (block.kind === "text" || !explanation) block.systemFacts = "只读查询已通过预检，未执行查询或保存工作台。"
            } else if (explanation && !question && !draft) {
                block.blocked = proposals.active || progress.rejectedOperation ? "validation" : "missing_step"
                turn.options.record?.({ kind: "decision", reason: block.blocked })
            }
        }
    }
    return blocks
}
