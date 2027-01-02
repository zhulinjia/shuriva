import { failureContext } from "./turn-progress.js"
import { protectContext } from "./turn-privacy.js"
import { isLocalRepair } from "./proposal-store.js"
import { auxiliaryCheck } from "./turn-failures.js"
import { stageCandidate } from "./task-delivery.js"
import { stageReplay } from "./workspace-stage.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { aiFailure } from "./failure.js"
import { prepareToolResult, reviewSqlProposal } from "./turn-proposals.js"
import { metadataRead } from "./turn-reads.js"
import { checkDelivery, recoverCheckpoint, recoverTurn } from "./turn-recovery.js"
import { continueLookup } from "./workspace-recovery.js"
import { isSqlTool, type SqlDescription } from "./tools/propose-sql.js"
import { rejectTool } from "./turn-repair.js"
import { validateSqlSchema } from "./schemas/workspace-tool-input.js"
import type { Call, Progress, Turn } from "./turn-state.js"
import type { WorkspaceToolResult } from "./tools/types.js"

function resolved(turn: Turn, progress: Progress, tool: string, cached = false) {
    const probe = auxiliaryCheck(tool, progress)
    if (tool !== "validate_query") {
        if (cached) progress.corrections.reused(tool, probe)
        else progress.corrections.passed(tool, { probe })
    }
    if (tool === "validate_query" && progress.proposals.active?.original.tool === tool) {
        progress.proposals.clear()
    }
    turn.failures.resolveLookup(tool, progress)
}

// Reuse is feedback about the whole decision, including mixed batches. Each
// item gets a reference but the no-progress counter is charged at most once.
async function completeReads(turn: Turn, progress: Progress) {
    if (progress.pending.length) return
    const { advanced, reused } = progress.reads.complete()
    const first = reused[0]
    const repeated = reused.find(r => !r.miss && (r.detail === "same_request" || r.detail === "same_result"))
    const allowed = continueLookup(turn, advanced || !first, repeated?.tool)
    if (!first) return
    const reason = first.detail === "validated" || first.detail === "empty_page" ? "no_progress" : "repeat_read"
    for (const { tool, ref, detail, cached } of reused) {
        const action = allowed ? "reuse" : "stalled"
        const decisions = turn.usage.readDecisions ??= []
        decisions.push({ tool, ref, action, detail, cached })
        turn.options.record?.({ kind: "decision", reason: allowed ? "reuse" : reason, tool, ref, detail, cached,
            batchSize: progress.batchIndex?.size ?? 1 })
    }
    if (allowed) {
        await checkDelivery(turn)
        return
    }
    if (!turn.budget.remainingRequests) turn.budget.stop("requests")
    return recoverTurn(turn, aiFailure("ai_no_progress"), undefined, {
        reason, tool: first.tool, observed: progress.reads.observed, mutation: progress.reads.validated === "mutation",
        miss: reused.some(r => r.miss), evidence: first.evidence?.rows.length ? first.evidence : undefined,
    })
}

async function blockSqlCorrection(turn: Turn, tool: string): Promise<AssistantBlock[]> {
    if (turn.checkpoint) return recoverCheckpoint(turn)
    await checkDelivery(turn)
    const reason = "修正后的 SQL 改变了数据源或操作类型，未执行。"
    turn.failures.rejectOperation([{ tool, code: "sql_destination", stage: "binding", path: ["destination"], reason }])
    return [{ kind: "question", blocked: "validation", options: [], text: reason }]
}

// Each source owns its connection. Only independent sources overlap. Join
// even on cancellation, then publish in input order, never completion order.
async function runPreflights(turn: Turn, progress: Progress, index: number, first: Call) {
    const { sql, results, reads, batchIndex } = progress
    const checks = progress.batchChecks
    if (!checks || first !== checks[0]) throw aiFailure("ai_invalid_tool_call")
    progress.batchChecks = undefined
    const tails = new Map<string, Promise<WorkspaceToolResult<unknown>>>()
    const prepared = new Map<Call, WorkspaceToolResult<unknown>>()
    if (checks.some(check => !sql.permitted(check))) return blockSqlCorrection(turn, first.tool)
    // runPrepared charges the projected result synchronously, in the same
    // order as admission. Only the database part waits for its source.
    const settled = await Promise.allSettled(checks.map(async call => {
        if (sql.prior(call)) return
        const id = call.args.sourceId
        if (typeof id !== "string") throw aiFailure("ai_invalid_tool_call")
        const previous = tails.get(id)
        const run = turn.tools.runPrepared(call.tool, call.args, async value => {
            await previous
            turn.check()
            return prepareToolResult(turn, call, value)
        })
        tails.set(id, run)
        prepared.set(call, await run)
    }))
    try {
        for (const result of settled) if (result.status === "rejected") throw result.reason
        await checkDelivery(turn)
    } catch (error) {
        for (const [offset, step] of checks.entries()) {
            turn.options.journal?.batchStatus(step, batchIndex?.get(step) ?? offset, prepared.get(step)?.ok)
        }
        throw error
    }
    for (const [offset, step] of checks.entries()) {
        const result = prepared.get(step)
        turn.options.journal?.tool(turn, step, result ?? { ok: true, data: { ref: sql.prior(step) } },
            { callIndex: batchIndex?.get(step) ?? offset, reused: !result })
    }
    const failed: { step: Call; failure: Extract<WorkspaceToolResult<unknown>, { ok: false }> }[] = []
    for (const [offset, step] of checks.entries()) {
        const callIndex = batchIndex?.get(step)
        const result = prepared.get(step)
        if (!result) {
            progress.corrections.reused(step.tool, auxiliaryCheck(step.tool, progress), progress.corrections.subject(step))
            reads.preflight(sql.prior(step)!, undefined, callIndex)
        } else if (result.ok) {
            const ref = "r" + (index + offset)
            sql.verified(step, ref)
            progress.corrections.passed(step.tool, {
                probe: auxiliaryCheck(step.tool, progress), subject: progress.corrections.subject(step),
            })
            reads.preflight(ref, "select", callIndex)
            results.add({ observation: { ref, tool: step.tool, data: result.data, callIndex } })
        } else {
            if (result.code === "output_limit") turn.budget.stop("output")
            if (result.code === "budget_exhausted") turn.budget.stop("tools")
            failed.push({ step, failure: result })
        }
    }
    turn.preflight = reads.validated
    const failure = failed.shift()
    if (failure) return rejectTool(turn, progress, failure.step, failure.failure, false, failed)
    resolved(turn, progress, first.tool, !prepared.size)
    return completeReads(turn, progress)
}

export async function runTool(turn: Turn, progress: Progress, index: number, step: Call): Promise<AssistantBlock[] | undefined> {
    const { scope, tools, check, signal, candidates, options: { onStage, session }, evidence, budget } = turn
    const { tool, args } = step
    const { sql, onlySource, reads, results } = progress
    // A successfully resolved patch submits the original tool's proposal.
    if (isLocalRepair(progress.decision)) turn.receipts.submit(tool)
    onStage?.(tool === "propose_workspace" ? "validation" : "tool")
    if (tool === "validate_query" && progress.batchIndex) return runPreflights(turn, progress, index, step)
    const read = metadataRead(tool, args, onlySource)
    if (read) {
        const prior = reads.find(read)
        if (prior) {
            turn.options.journal?.tool(turn, step, { ok: true, data: { ref: prior.ref } }, { reused: true })
            resolved(turn, progress, tool, true)
            reads.reuse(prior, progress.batchIndex?.get(step), false, results.restore(prior.ref))
            return completeReads(turn, progress)
        }
    }
    const parsed = tool === "validate_query" && validateSqlSchema.safeParse(args)
    const checkStep = parsed && parsed.success ? { ...step, args: parsed.data } : step
    if (isSqlTool(tool)) {
        if (!sql.permitted(step)) return blockSqlCorrection(turn, tool)
        const verified = sql.prior(checkStep)
        if (verified) {
            turn.options.journal?.tool(turn, step, { ok: true, data: { ref: verified } }, { reused: true })
            progress.corrections.reused(tool, auxiliaryCheck(tool, progress), progress.corrections.subject(step))
            resolved(turn, progress, tool, true)
            reads.preflight(verified)
            turn.preflight = reads.validated
            return completeReads(turn, progress)
        }
    }
    // Memoize only exact failures. Read dependencies change with authorized
    // binding evidence, not when the assistant merely looks up parameter help.
    const key = [step, failureContext(turn, progress, step)]
    const previous = budget.progress.previous(key)
    if (previous) {
        turn.options.journal?.tool(turn, step, previous, { reused: true })
        return rejectTool(turn, progress, step, previous, true)
    }
    if (!tools.remainingCalls) budget.stop("tools")
    // A compiled plan queues an operation without a fresh provider decision.
    // Queued members of a model metadata batch retain their original source.
    const system = progress.decision === undefined && !progress.batchIndex
    const replay = stageReplay(turn, step)
    if (replay === "invalid") return rejectTool(turn, progress, step, {
        ok: false, code: "invalid_input", message: "分组增量未通过校验。",
        validation: [{ code: "invalid_reference", path: ["baseRef"], reason: "请保留已通过的分组，仅修正当前组的增量。" }],
    })
    const origin = turn.options.journal?.call
    const result = await tools.runPrepared(tool, args, value => prepareToolResult(turn, step, value), system, replay === "operations")
    turn.options.journal?.tool(turn, step, result, { system, repair: isLocalRepair(progress.decision) }, origin)
    if (!result.ok) {
        budget.progress.remember(key, result)
        return rejectTool(turn, progress, step, result)
    }
    if (candidates.accepted) turn.receipts.draftGenerated = true
    const ref = "r" + index
    if (tool === "inspect_field" && turn.inspections?.dictionaries.proposal) {
        protectContext(turn)
        await checkDelivery(turn)
        return [{ kind: "text", refs: [], privateContext: true,
            text: "已准备好数据源显示设置，确认后用于后续生成。已保存的工作台不会自动改变。" }]
    }
    if (read) {
        resolved(turn, progress, tool)
        const prior = reads.equivalent(read, result.data)
        if (prior) {
            reads.reuse(prior, progress.batchIndex?.get(step), true, results.restore(prior.ref))
            return completeReads(turn, progress)
        }
        const block = evidence.block(session, scope, tool, args, ref, result.data)
        reads.record(read, ref, block, result.data)
        results.add({ observation: { ref, tool, data: result.data }, evidence: block }, true)
        return completeReads(turn, progress)
    }
    if (tool === "validate_query") {
        sql.verified(checkStep, ref)
        reads.preflight(ref, (result.data as SqlDescription).operation === "select" ? "select" : "mutation")
        turn.preflight = reads.validated
        budget.progress.advanced()
    } else if (tool === "update_task_progress") {
        const status = turn.taskProgress?.items.map(({ id, status, dependsOn }) => ({ id, status, dependsOn }))
        if (!budget.attempt(tool, status, turn.checkpoint?.ref)) throw aiFailure("ai_no_progress")
    } else if (tool === "inspect_field") {
        budget.progress.observed()
    } else {
        budget.progress.advanced()
    }
    const probe = auxiliaryCheck(tool, progress)
    const local = isLocalRepair(progress.decision)
    const checked = local && progress.proposals.active ? progress.proposals.active.original : step
    progress.corrections.passed(tool, { probe, local, subject: progress.corrections.subject(checked) })
    if (!probe) {
        progress.proposals.clear()
        turn.failures.resolveProposal()
    } else {
        turn.failures.resolveLookup(tool, progress)
    }
    if (tool === "propose_workspace" && args.checkpoint === true) {
        await checkDelivery(turn)
        stageCandidate(turn, ref, args, step.stage)
        return
    }
    if (tool === "propose_sql") {
        const block = await reviewSqlProposal(turn, args, result)
        if (block.kind !== "draft") return [block]
    }
    if (tool === "propose_sql" || tool === "propose_workspace" || tool === "apply_field_dictionary") {
        if (!candidates.accepted) throw aiFailure("ai_invalid_reference")
        if (args.followUp !== true || turn.modelInterruption || !turn.budget.remainingRequests) {
            onStage?.("delivery")
            await checkDelivery(turn)
            return [candidates.accepted]
        }
        await scope.assertStructureCurrent(signal)
        check()
    }
    results.add({
        observation: { ref, tool, data: result.data },
        draft: tool === "propose_workspace" ? candidates.accepted : undefined,
    })
}
