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
import { rejectTool } from "./turn-repair.js"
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
    if (advanced) turn.budget.progress.advanced()
    const first = reused[0]
    if (!first) return
    const allowed = advanced || turn.budget.progress.duplicate()
    const reason = first.detail === "validated" || first.detail === "empty_page" ? "no_progress" : "repeat_read"
    for (const { tool, ref, detail, cached } of reused) {
        const action = allowed ? "reuse" : "stalled"
        const decisions = turn.usage.readDecisions ??= []
        decisions.push({ tool, ref, action })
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

export async function runTool(turn: Turn, progress: Progress, index: number, step: Call): Promise<AssistantBlock[] | undefined> {
    const { scope, tools, check, signal, candidates, options: { onStage, session }, evidence, budget } = turn
    const { tool, args } = step
    const { sql, onlySource, reads, results } = progress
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
        if (!sql.permitted(step)) {
            if (turn.checkpoint) return recoverCheckpoint(turn)
            await checkDelivery(turn)
            return [{ kind: "question", blocked: "validation", options: [], text: "修正后的 SQL 改变了数据源或操作类型，未执行。" }]
        }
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
    const key = [progress.editPlan, step, reads.dependencies(step), tool === "propose_workspace" && turn.targets]
    const previous = budget.progress.previous(key)
    if (previous) {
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
    const ref = "r" + index
    if (tool === "inspect_field" && turn.inspections?.dictionaries.proposal) {
        protectContext(turn)
        await checkDelivery(turn)
        return [{ kind: "text", refs: [], privateContext: true,
            text: "已准备好数据源显示设置，确认后用于后续生成。已保存的工作台不会自动改变。" }]
    }
    if (tool === "inspect_field" && typeof args.targetRef === "string" && turn.inspections && !turn.inspections.active) {
        turn.inspected ??= new Map()
        const data = result.data
        turn.inspected.set(args.targetRef, !!data && typeof data === "object" && "mapped" in data && data.mapped === true)
    }
    if (read) {
        resolved(turn, progress, tool)
        const prior = reads.equivalent(read, result.data)
        if (prior) {
            reads.reuse(prior, progress.batchIndex?.get(step), true, results.restore(prior.ref))
            return completeReads(turn, progress)
        }
        const block = evidence.block(session, scope, tool, args, ref)
        reads.record(read, ref, block, result.data)
        results.add({ observation: { ref, tool, data: result.data }, evidence: block }, true)
        return completeReads(turn, progress)
    }
    if (tool === "update_task_progress" && turn.recovery) {
        turn.recovery.phase = "deliver"
        await checkDelivery(turn)
        return
    }
    if (tool === "validate_query") {
        sql.verified(checkStep, ref)
        reads.preflight(ref, (result.data as SqlDescription).operation === "select" ? "select" : "mutation")
        turn.preflight = reads.validated
        budget.progress.advanced()
    } else {
        budget.progress.observed()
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
    if (tool === "propose_sql") return [await reviewSqlProposal(turn, args, result)]
    if (tool === "query_dataset" || tool === "propose_workspace" || tool === "apply_field_dictionary") {
        if (!candidates.accepted || (tool === "query_dataset" && candidates.accepted.presentation !== "live"))
            throw aiFailure("ai_invalid_reference")
        if (await reviewDraft(turn, candidates.accepted, { step, ref }) === "revise") return
        if (args.followUp !== true || !turn.budget.remainingRequests) {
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
