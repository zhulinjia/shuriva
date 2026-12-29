import { failureContext } from "./turn-progress.js"
import { protectContext } from "./turn-privacy.js"
import { stageCandidate } from "./task-delivery.js"
import { stageReplay } from "./workspace-stage.js"
import { assertDraftGoal, reviewDraft } from "./delivery-review.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { modelToolSchema } from "../../shared/schemas/assistant-trace.js"
import { aiFailure } from "./failure.js"
import { prepareToolResult, reviewSqlProposal } from "./turn-proposals.js"
import { metadataRead } from "./turn-reads.js"
import { checkDelivery, recoverCheckpoint, recoverTurn } from "./turn-recovery.js"
import { isSqlTool, type SqlDescription } from "./tools/propose-sql.js"
import { rejectTool, retryEffect } from "./turn-repair.js"
import { validateSqlSchema } from "./schemas/workspace-tool-input.js"
import type { Call, Progress, Turn } from "./turn-state.js"

function resolved(turn: Turn, progress: Progress, tool: string) {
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
    const allowed = turn.budget.progress.read(advanced || !first)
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
    turn.failures.rejectPlan([{ tool, code: "sql_destination", stage: "binding", path: ["destination"], reason }])
    return [{ kind: "question", blocked: "validation", options: [], text: reason }]
}

export async function runTool(turn: Turn, progress: Progress, index: number, step: Call): Promise<AssistantBlock[] | undefined> {
    const { scope, tools, check, signal, candidates, options: { onStage, session }, evidence, budget } = turn
    const { tool, args } = step
    const { sql, onlySource, reads, results } = progress
    // A successfully resolved patch submits the original tool's proposal.
    const decision = progress.decision
    if (decision && typeof decision === "object" && "tool" in decision && decision.tool === "repair_proposal")
        turn.receipts.submit(tool)
    onStage?.(tool === "propose_workspace" || tool === "query_dataset" ? "validation" : "tool")
    const read = metadataRead(tool, args, onlySource)
    if (read) {
        const prior = reads.find(read)
        if (prior) {
            resolved(turn, progress, tool)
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
            resolved(turn, progress, tool)
            reads.preflight(verified)
            turn.preflight = reads.validated
            return completeReads(turn, progress)
        }
    }
    // Memoize only exact failures. Read dependencies change with authorized
    // binding evidence, not when the assistant merely looks up parameter help.
    // Targets are stripped from tool arguments. A corrected stage target
    // can make the very same document verifiable on its next submission.
    const key = [step, failureContext(turn, progress, step)]
    const previous = budget.progress.previous(key)
    if (previous) {
        await checkDelivery(turn)
        turn.options.record?.({ kind: "decision", reason: "reuse", detail: "same_failure", cached: true,
            tool: modelToolSchema.safeParse(tool).data })
        return rejectTool(turn, progress, step, previous)
    }
    if (!tools.remainingCalls) budget.stop("tools")
    // A compiled plan queues an operation without a fresh provider decision.
    // Queued members of a model metadata batch retain their original source.
    const system = progress.decision === undefined && !progress.batchIndex
    const replay = stageReplay(turn, step)
    if (replay === "invalid") return rejectTool(turn, progress, step, {
        ok: false, code: "invalid_input", message: "分组增量未通过校验。",
        validation: [{ code: "invalid_reference", path: ["stage"], reason: "请保留已通过的分组，仅修正当前组的增量。" }],
    })
    const result = await tools.runPrepared(tool, args, value => prepareToolResult(turn, step, value), system, replay === "operations")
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
        // An accepted tool call can still fail effect verification. It is not new binding evidence.
        budget.progress.advanced()
    }
    if (tool !== "validate_query" || !progress.proposals.active || progress.proposals.active.original.tool === tool) {
        progress.proposals.clear()
        turn.failures.resolveProposal()
    }
    assertDraftGoal(turn)
    if (tool === "propose_workspace" && args.checkpoint === true) {
        await checkDelivery(turn)
        stageCandidate(turn, ref, args, step.stage)
        return
    }
    if (tool === "propose_sql") {
        const block = await reviewSqlProposal(turn, args, result)
        if (block.kind !== "draft") return [block]
    }
    if (tool === "propose_sql" || tool === "query_dataset" || tool === "propose_workspace" || tool === "apply_field_dictionary") {
        if (!candidates.accepted || (tool === "query_dataset" && candidates.accepted.presentation !== "live"))
            throw aiFailure("ai_invalid_reference")
        const reviewed = await reviewDraft(turn, candidates.accepted, tool === "propose_sql" ? undefined : { step, ref })
        if (reviewed === "revise") return
        if (reviewed) {
            retryEffect(turn, progress, step, reviewed.mismatch)
            return
        }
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
