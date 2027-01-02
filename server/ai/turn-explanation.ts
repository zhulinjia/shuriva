import { scopeReason, wrongTargetReason } from "./turn-repair.js"
import { modelToolSchema, rejectedBatchSchema, traceIssueSchema, type BlockedReason } from "../../shared/schemas/assistant-trace.js"
import { assistantTurnSchema, type AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { inspectionOutcome, toolIssueLabels, toolIssueSchema } from "../../shared/schemas/assistant-activity.js"
import { toolResultDetail } from "./activity.js"
import { FAILURE_EXPLANATION_PROMPT } from "./prompt.js"
import { diagnosticFields } from "./schemas/diagnostic-fields.js"
import { scriptReasons, transformBlockSchema, transformFailure } from "./schemas/transform-plan.js"
import { nextStep } from "./turn-planning.js"
import { isReadTool } from "./turn-reads.js"
import { checkDelivery, limitReason, memoryStallReason, optionalSummaryFailed, rejectedModes, structureProblem, unchangedReason } from "./turn-recovery.js"
import type { Feedback } from "./validation-feedback.js"
import type { TurnResults } from "./turn-results.js"
import type { Turn } from "./turn-state.js"

// A failed business check can be a successful tool call. Keep it visible even
// when the last attempted solution failed in a different specialist.
function inspectionFacts(results: TurnResults) {
    const latest = new Set<string>()
    return [...results.observations()].reverse().flatMap(({ tool, data }) => {
        if (tool !== "inspect_field") return []
        if (data && typeof data === "object" && "targetRef" in data && typeof data.targetRef === "string") {
            if (latest.has(data.targetRef)) return []
            latest.add(data.targetRef)
        }
        const detail = toolResultDetail(tool, { ok: true, data })
        if (!detail.inspection || detail.inspection === "success") return []
        return [{ ...detail, reason: detail.issue ? toolIssueLabels[detail.issue]
            : inspectionOutcome(detail.inspection, detail.valueLimit, detail.reusedDictionary) }]
    }).reverse()
}

type Withheld = { allOrNothing: true; unverified?: number; interrupted?: boolean }

// A different lookup can return the same page. That still ran the tool, but
// TurnResults keeps only the first page. A recall never runs a lookup.
function readFacts(turn: Turn, results: TurnResults) {
    const checks = results.observations().map(item => item.tool).filter(isReadTool)
    const completedChecks = [...new Set(checks)]
    const decisions = turn.usage.readDecisions ?? []
    const reads = decisions.filter(d => isReadTool(d.tool))
    const stalled = decisions.filter(d => d.action === "stalled").map(({ tool, detail, cached }) => ({ tool, detail, cached }))
    const readSummary = {
        executed: checks.length + reads.filter(d => !d.cached && d.detail === "same_result").length,
        cached: reads.filter(d => d.cached).length,
        recalled: decisions.filter(d => d.tool === "recall_results").length,
        ...(stalled.length && { stalled }),
    }
    return { completedChecks, ...(decisions.length && { readSummary }) }
}

function checkFacts(turn: Turn, issue: Feedback, privateContext: boolean) {
    const [root] = issue.path
    const conflict = issue.code === "destination" && turn.delivery?.goal
    const toolIssue = toolIssueSchema.safeParse(issue.code).data
    const validation = issue.tool === "plan_transform" && issue.code === "invalid_transform" && transformFailure(issue.path)
    const transformBlocked = transformBlockSchema.safeParse(issue.constraint?.transformBlocked).data
    const batch = issue.batch && rejectedBatchSchema.safeParse(issue.batch).data
    const modes = rejectedModes(issue)
    const structure = !privateContext && structureProblem(issue)
    return {
        ...(issue.cached && { cached: true }),
        ...(batch && { batch: { ...batch, attempts: turn.failures.rejectedBatches } }),
        tool: modelToolSchema.safeParse(issue.tool).data, stage: issue.stage, code: traceIssueSchema.safeParse(issue.code).data,
        ...(root === "target" && issue.code === "scope_restricted" && { reason: scopeReason }),
        ...(turn.targetId && issue.code === "unknown_target" && { reason: wrongTargetReason }),
        ...(issue.code === "unchanged" && { reason: unchangedReason }),
        ...(issue.tool === "organize_context" && issue.code === "no_progress" && { reason: memoryStallReason }),
        ...(issue.code === "invalid_union" && { reason: "提交的对象结构或操作类型不符合当前工具的要求。" }),
        ...(issue.code === "unrecognized_keys" && { reason: "提交的设置包含工具未声明的属性。" }),
        ...(issue.code === "invalid_type" && { reason: "提交的参数缺失或类型不正确。" }),
        ...(toolIssue && { reason: toolIssueLabels[toolIssue] }),
        ...(validation && { reason: validation }),
        ...(transformBlocked && { transformBlocked, reason: scriptReasons[transformBlocked] }),
        ...(structure && { reason: structure }),
        ...(conflict && { goal: conflict }),
        ...modes,
        ...(!privateContext && { path: diagnosticFields.pathOf(issue.path) }),
    }
}

// The user can always distinguish an observed result from an optional model
// interpretation. Counters refer to invocations, not generated documents.
function systemFacts(turn: Turn, withheld: Withheld | undefined, privateContext: boolean, blocked: BlockedReason) {
    const { receipts, failures } = turn
    const parts: string[] = []
    const checks = receipts.submissions
    const passed = checks.find(s => s.tool === "validate_query")?.passed
    if (passed) parts.push(`${passed} 次语句预检通过。`)
    const workspace = checks.find(s => s.tool === "propose_workspace")
    if (workspace?.executed) {
        parts.push(workspace.passed ? `工作台方案已校验 ${workspace.executed} 次，${workspace.passed} 次通过。` : "工作台方案已提交校验，未通过。")
    } else if (workspace?.submitted) parts.push("已尝试提交工作台方案，未进入工作台校验。")
    if (checks.some(s => s.tool === "apply_field_dictionary" && s.passed)) parts.push("字典草稿已通过校验。")
    if (checks.some(s => s.tool === "propose_sql" && s.failed)) parts.push("有语句提案未通过检查。")
    if (withheld) parts.push("已生成草稿，仍有待办，已按要求暂缓整体交付。")
    else {
        if (!privateContext && failures.proposalChecks) {
            const problems = failures.proposalChecks.map(structureProblem)
            for (const problem of new Set(problems)) if (problem) parts.push(problem)
        }
        if (failures.latestFailure?.batch || failures.primary?.batch) parts.push("最近一批操作的组合不符合要求，整批未执行。")
        const limit = limitReason(turn)
        if (limit || blocked === "turn_limit") parts.push(limit ?? "本轮处理已达上限。")
        else if (blocked === "no_progress" || blocked === "repeat_read") parts.push("重复尝试未取得进展，本轮已停止。")
        if (receipts.draftGenerated) parts.push("本轮生成过候选草稿。")
    }
    if (checks.some(s => s.tool === "propose_sql" || s.tool === "validate_query"))
        parts.push("未交付新草稿或语句方案，未执行用户语句，也未保存修改。")
    else parts.push("未交付新草稿，也未保存修改。")
    return parts.join("")
}

// A terminal explanation never reopens the tool loop. Only send names of
// completed checks and fixed protocol properties, never a submitted value,
// tool payload, diagnostic message or the contents of a private exchange.
export async function explainFailure(turn: Turn, facts: TurnResults | { withheld: Withheld }, blocks: AssistantBlock[]): Promise<AssistantBlock[]> {
    const withheld = "withheld" in facts ? facts.withheld : undefined
    const results = "withheld" in facts ? undefined : facts
    const { budget, failures, receipts } = turn
    const issue = withheld ? undefined : failures.primary
    const notice = blocks.find(block => (block.kind === "question" || block.kind === "text") && block.blocked)
    if ((notice?.kind !== "question" && notice?.kind !== "text") || !notice.blocked ||
        !withheld && (turn.checkpoint || turn.candidates.accepted)) return blocks
    const privateContext = !!(notice.privateContext || turn.privateContext || turn.privateTask || turn.inspections?.active)
    notice.systemFacts = systemFacts(turn, withheld, privateContext, notice.blocked)
    if (notice.modelText) return blocks
    if (turn.modelInterruption) {
        return blocks.map(item => item === notice ? { ...notice, text: turn.modelInterruption + notice.text } : item)
    }
    const inspections = results ? inspectionFacts(results) : []
    if (turn.inspections?.exhausted && !inspections.some(item => item.inspection === "value_budget_exhausted"))
        inspections.push({ inspection: "value_budget_exhausted", reason: inspectionOutcome("value_budget_exhausted") })
    const fallback = () => {
        if (!inspections.length) return blocks
        const facts = [...new Set(inspections.map(item => item.reason))].join("、")
        const cause = (facts ? "字段核对中发现" + facts + "。" : "")
        return blocks.map(item => item === notice ? { ...notice, text: cause + notice.text } : item)
    }
    if (!budget.remainingRequests || !budget.remainingInputBytes || budget.remainingOutputTokens === 0) return fallback()
    const stopped = budget.stopped
    const sizeLimit = stopped === "bytes" ? { scope: "turn", maxBytes: budget.limits.requestKiB * 1024, remainingBytes: budget.remainingBytes }
        : stopped === "context" ? { scope: "request", maxBytes: budget.limits.promptKiB * 1024 } : undefined
    // Internal callers can enter the service without the HTTP input parser.
    // A rejected instruction cannot authorize even a compact model request.
    if (!assistantTurnSchema.shape.instruction.safeParse(turn.context.instruction).success) return fallback()
    const failedCheck = issue && checkFacts(turn, issue, privateContext)
    const latest = withheld ? undefined : failures.latestFailure
    const checks = withheld || privateContext ? undefined : failures.proposalChecks
    const reads = results && readFacts(turn, results)
    const { submissions } = receipts
    if (!withheld && !issue && !latest && !submissions.length && !reads?.readSummary?.stalled &&
        !sizeLimit && !inspections.length) return blocks
    const prompt = {
        purpose: "explain_failure", surface: turn.context.surface,
        ...(!privateContext && !sizeLimit && !withheld && { instruction: turn.context.instruction }),
        ...(reads ?? { withheld }),
        ...(submissions.length && { submissions }),
        outcome: { draftGenerated: !!withheld || receipts.draftGenerated, delivered: false, saved: false, statementExecuted: false },
        ...(inspections.length && { inspections }),
        stopped: stopped ?? notice.blocked,
        ...(sizeLimit && { sizeLimit }),
        ...(!withheld && turn.preflight && { preflight: { operation: turn.preflight, executed: false } }),
        failedCheck,
        ...(checks && checks.length > 1 && { proposalChecks: checks.map(check => checkFacts(turn, check, false)) }),
        ...(latest && (!privateContext || latest.batch) && { latestFailure: checkFacts(turn, latest, privateContext) }),
    }
    await checkDelivery(turn)
    turn.options.onStage?.("model")
    try {
        const step = await nextStep(turn, prompt, undefined, { explanation: true, systemPrompt: FAILURE_EXPLANATION_PROMPT })
        const block = step.kind === "finish" && step.blocks[0]
        if (block && block.kind === "explanation") {
            const reply: AssistantBlock = { kind: "text", text: block.text, refs: [], blocked: notice.blocked,
                modelText: true, systemFacts: notice.systemFacts, ...(privateContext && { privateContext: true }) }
            return blocks.map(item => item === notice ? reply : item)
        }
    } catch (error) {
        if (!optionalSummaryFailed(error)) throw error
    } finally {
        // If this optional request was also too large, retain the primary limit.
        budget.stopped = stopped
        turn.options.onStage?.("delivery")
        await checkDelivery(turn)
    }
    return fallback()
}
