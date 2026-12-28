import { modelToolSchema, traceIssueSchema, traceTargetPropertySchema } from "../../shared/schemas/assistant-trace.js"
import { assistantTurnSchema, type AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { workspaceGoal } from "./delivery-goal.js"
import { FAILURE_EXPLANATION_PROMPT } from "./prompt.js"
import { diagnosticFields } from "./schemas/diagnostic-fields.js"
import { proposalSchema } from "./schemas/workspace-tool-input.js"
import { nextStep } from "./turn-planning.js"
import { isReadTool } from "./turn-reads.js"
import { checkDelivery, optionalSummaryFailed } from "./turn-recovery.js"
import type { TurnResults } from "./turn-results.js"
import type { Turn } from "./turn-state.js"

// A terminal explanation never reopens the tool loop. Only send names of
// completed checks and fixed protocol properties, never a submitted value,
// tool payload, diagnostic message or the contents of a private exchange.
export async function explainFailure(turn: Turn, results: TurnResults, blocks: AssistantBlock[]): Promise<AssistantBlock[]> {
    const { budget, failures } = turn
    const issue = failures.primary
    const notice = blocks.find(block => block.kind === "question" && block.blocked && !block.modelText)
    if (notice?.kind !== "question" || !budget.remainingRequests || !budget.remainingInputBytes || budget.remainingOutputTokens === 0 ||
        turn.checkpoint || turn.candidates.accepted) return blocks
    const [root, index, property] = issue?.path ?? []
    const stopped = budget.stopped
    const sizeLimit = stopped === "bytes" ? { scope: "turn", maxBytes: budget.limits.requestKiB * 1024, remainingBytes: budget.remainingBytes }
        : stopped === "context" ? { scope: "request", maxBytes: budget.limits.promptKiB * 1024 } : undefined
    // Internal callers can enter the service without the HTTP input parser.
    // A rejected instruction cannot authorize even a compact model request.
    if (sizeLimit && !assistantTurnSchema.shape.instruction.safeParse(turn.context.instruction).success) return blocks
    const conflict = issue?.code === "destination" && turn.delivery?.goal
    if (!sizeLimit && !issue?.batch && !conflict && !workspaceGoal(turn) && root !== "delivery" && root !== "targets") return blocks
    if (!sizeLimit && notice.blocked !== "no_progress" && notice.blocked !== "repeat_read" &&
        !(notice.blocked === "turn_limit" && (stopped === "repairs" || stopped === "tools"))) return blocks

    const privateContext = !!(notice.privateContext || turn.privateContext || turn.privateTask || turn.inspections?.active)
    const modeCheck = root === "mode" && issue?.tool === "propose_workspace" && workspaceGoal(turn)
    const prompt = {
        purpose: "explain_failure", surface: turn.context.surface,
        ...(!privateContext && !sizeLimit && { instruction: turn.context.instruction }),
        completedChecks: [...new Set(results.observations().map(item => item.tool).filter(isReadTool))],
        stopped: stopped ?? notice.blocked,
        ...(sizeLimit && { sizeLimit }),
        ...(turn.preflight && { preflight: { operation: turn.preflight, executed: false } }),
        failedCheck: issue && {
            ...(issue.batch && { batch: { ...issue.batch, attempts: failures.rejectedBatches } }),
            tool: modelToolSchema.safeParse(issue.tool).data, stage: issue.stage, code: traceIssueSchema.safeParse(issue.code).data,
            ...(root === "targets" && { section: root, targetProperty: traceTargetPropertySchema.safeParse(property).data,
                ...(typeof index === "number" && { targetIndex: index }) }),
            ...(root === "delivery" && { section: root }),
            ...(conflict && { goal: conflict }),
            ...(modeCheck && { section: "mode", goal: turn.delivery?.goal,
                allowedModes: issue.constraint?.choices?.filter(mode => proposalSchema.shape.mode.safeParse(mode).success) }),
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
    return blocks
}
