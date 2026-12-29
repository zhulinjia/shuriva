import { scopeReason, wrongTargetReason } from "./turn-repair.js"
import { modelToolSchema, traceIssueSchema, traceTargetPropertySchema } from "../../shared/schemas/assistant-trace.js"
import { assistantTurnSchema, type AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { inspectionOutcome, toolIssueLabels, toolIssueSchema } from "../../shared/schemas/assistant-activity.js"
import { toolResultDetail } from "./activity.js"
import { FAILURE_EXPLANATION_PROMPT } from "./prompt.js"
import { diagnosticFields } from "./schemas/diagnostic-fields.js"
import { scriptReasons, transformBlockSchema, transformFailure } from "./schemas/transform-plan.js"
import { nextStep } from "./turn-planning.js"
import { isReadTool } from "./turn-reads.js"
import { checkDelivery, editConstraintReason, optionalSummaryFailed, rejectedModes, unchangedReason } from "./turn-recovery.js"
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

// A terminal explanation never reopens the tool loop. Only send names of
// completed checks and fixed protocol properties, never a submitted value,
// tool payload, diagnostic message or the contents of a private exchange.
export async function explainFailure(turn: Turn, facts: TurnResults | { withheld: Withheld }, blocks: AssistantBlock[]): Promise<AssistantBlock[]> {
    const withheld = "withheld" in facts ? facts.withheld : undefined
    const privateReviewBlocked = withheld && turn.privateReviewBlocked ? "必要交付条件涉及受保护信息，未能安全提交独立复核。" : undefined
    const results = "withheld" in facts ? undefined : facts
    const { budget, failures, receipts } = turn
    const issue = withheld ? undefined : failures.primary
    const notice = blocks.find(block => block.kind === "question" && block.blocked && !block.modelText)
    if (notice?.kind !== "question" || !withheld && (turn.checkpoint || turn.candidates.accepted)) return blocks
    if (turn.modelInterruption) {
        return blocks.map(item => item === notice ? { ...notice, text: turn.modelInterruption + (privateReviewBlocked ?? "") + notice.text } : item)
    }
    const inspections = results ? inspectionFacts(results) : []
    if (turn.inspections?.exhausted && !inspections.some(item => item.inspection === "value_budget_exhausted"))
        inspections.push({ inspection: "value_budget_exhausted", reason: inspectionOutcome("value_budget_exhausted") })
    const fallback = () => {
        if (!inspections.length && !privateReviewBlocked) return blocks
        const facts = [...new Set(inspections.map(item => item.reason))].join("、")
        const cause = (privateReviewBlocked ?? "") + (facts ? "字段核对中发现" + facts + "。" : "")
        return blocks.map(item => item === notice ? { ...notice, text: cause + notice.text } : item)
    }
    if (!budget.remainingRequests || !budget.remainingInputBytes || budget.remainingOutputTokens === 0) return fallback()
    const [root, index, property] = issue?.path ?? []
    const stopped = budget.stopped
    const sizeLimit = stopped === "bytes" ? { scope: "turn", maxBytes: budget.limits.requestKiB * 1024, remainingBytes: budget.remainingBytes }
        : stopped === "context" ? { scope: "request", maxBytes: budget.limits.promptKiB * 1024 } : undefined
    // Internal callers can enter the service without the HTTP input parser.
    // A rejected instruction cannot authorize even a compact model request.
    if (!assistantTurnSchema.shape.instruction.safeParse(turn.context.instruction).success) return fallback()
    const conflict = issue?.code === "destination" && turn.delivery?.goal
    const toolIssue = toolIssueSchema.safeParse(issue?.code).data
    const validation = issue?.tool === "plan_transform" && issue.code === "invalid_transform" && transformFailure(issue.path)
    const transformBlocked = transformBlockSchema.safeParse(issue?.constraint?.transformBlocked).data
    // A follow-up can stall while gathering evidence, before any declaration.
    const reads = results && readFacts(turn, results)
    // A rejected declaration is not committed. Report the validator’s actual allowed modes.
    const modes = issue && rejectedModes(issue)
    const { submissions } = receipts
    if (!withheld && !turn.delivery && !modes && !reads?.readSummary?.stalled && !sizeLimit && !issue?.batch && !toolIssue && issue?.tool !== "plan_transform" && !transformBlocked && !inspections.length &&
        issue?.tool !== "write_transform" && issue?.tool !== "name_fields" && root !== "delivery" && root !== "targets") return blocks
    const privateContext = !!(notice.privateContext || turn.privateContext || turn.privateTask || turn.inspections?.active)
    const prompt = {
        purpose: "explain_failure", surface: turn.context.surface,
        ...(!privateContext && !sizeLimit && !withheld && { instruction: turn.context.instruction }),
        ...(reads ?? { withheld }),
        ...(submissions.length && { submissions }),
        outcome: { draftGenerated: !!withheld || receipts.draftGenerated, delivered: false, saved: false, statementExecuted: false },
        ...(inspections.length && { inspections }),
        ...(privateReviewBlocked && { privateReviewBlocked }),
        stopped: stopped ?? notice.blocked,
        ...(sizeLimit && { sizeLimit }),
        ...(!withheld && turn.preflight && { preflight: { operation: turn.preflight, executed: false } }),
        failedCheck: issue && {
            ...(issue.batch && { batch: { ...issue.batch, attempts: failures.rejectedBatches } }),
            tool: modelToolSchema.safeParse(issue.tool).data, stage: issue.stage, code: traceIssueSchema.safeParse(issue.code).data,
            ...(root === "target" && issue.code === "scope_restricted" && { reason: scopeReason }),
            ...(turn.targetId && issue.code === "unknown_target" && { reason: wrongTargetReason }),
            ...(issue.code === "review_incomplete" && { reason: "展示方案未通过目标或实际效果复核，本轮未应用该提案。" }),
            ...(issue.code === "unchanged" && { reason: unchangedReason }),
            ...(issue.code === "edit_constraint" && root === "editPlan" && { reason: editConstraintReason }),
            ...(issue.code === "invalid_union" && { reason: "提交的对象结构或操作类型不符合当前工具的要求。" }),
            ...(issue.code === "unrecognized_keys" && { reason: "提交的设置包含工具未声明的属性。" }),
            ...(issue.code === "invalid_type" && { reason: "提交的参数缺失或类型不正确。" }),
            ...(toolIssue && { reason: toolIssueLabels[toolIssue] }),
            ...(validation && { reason: validation }),
            ...(transformBlocked && { transformBlocked, reason: scriptReasons[transformBlocked] }),
            ...(root === "targets" && { section: root, targetProperty: traceTargetPropertySchema.safeParse(property).data,
                ...(typeof index === "number" && { targetIndex: index }) }),
            ...(root === "delivery" && { section: root }),
            ...(conflict && { goal: conflict }),
            ...modes,
            ...(!privateContext && root !== "targets" && { path: diagnosticFields.pathOf(issue.path) }),
        },
    }
    await checkDelivery(turn)
    turn.options.onStage?.("model")
    try {
        const step = await nextStep(turn, prompt, undefined, { explanation: true, systemPrompt: FAILURE_EXPLANATION_PROMPT })
        const block = step.kind === "finish" && step.blocks[0]
        if (block && block.kind === "explanation") {
            const reply: AssistantBlock = { kind: "text", text: block.text, refs: [], blocked: notice.blocked,
                modelText: true, ...(privateContext && { privateContext: true }) }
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
