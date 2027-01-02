import { aiFailure } from "./failure.js"
import { workspaceCheckSchema } from "./schemas/workspace-tool-input.js"
import { declarations } from "./tools/declarations.js"
import { privateDecision } from "./turn-privacy.js"
import { checkDelivery } from "./turn-recovery.js"
import type { Call, Progress, Turn } from "./turn-state.js"
import { parseToolInput, workspaceFeedback, type Feedback } from "./validation-feedback.js"
import { proposalFeedback } from "./proposal-view.js"
import { rejectedProposalInput, rejectionContext } from "./turn-repair.js"

export const workspaceCheckTools = declarations([{
    name: "check_workspace", inputSchema: workspaceCheckSchema, rawInput: true,
    description: "可选静态核对。按本步工作台提交契约填 mode 和完整 candidate，检查 SQL、绑定和布局。只返回诊断，不执行、不暂存、不提交。依据充分可直接提交。",
}])

export type WorkspaceCheck = { consistent: boolean; issues?: Feedback[]; more?: boolean }

// Never echo candidate text, values, private approvals or an editor snapshot.
// The latest diagnostic is for the next public decision only, not evidence.
function report(issues: Feedback[], room: number, truncated: boolean): WorkspaceCheck {
    if (!issues.length) return { consistent: true }
    const result: WorkspaceCheck = { consistent: false, issues, more: true }
    const fits = () => Buffer.byteLength(JSON.stringify({ ok: true, data: result })) <= room
    if (fits()) return truncated ? result : { consistent: false, issues }
    while (issues.length > 1 && !fits()) issues.pop()
    if (!fits()) {
        const { path, code, stage, reason } = issues[0]!
        result.issues = [{ path, code, stage, reason }]
    }
    return result
}

export async function checkWorkspace(turn: Turn, progress: Progress, args: Call["args"]) {
    if (turn.privateContext || privateDecision(turn) || turn.candidates.accepted || !turn.tools.tools.propose_workspace)
        throw aiFailure("ai_invalid_tool_call")
    // Resolving omitted IDs and titles can increase the size after dispatch.
    if (!turn.tools.withinInput(args)) turn.budget.stop("input")
    await checkDelivery(turn)
    const input = parseToolInput(workspaceCheckSchema, args)
    const parsed = input.success ? turn.tools.checkWorkspaceInput(input.data) : input
    if (!parsed) throw aiFailure("ai_invalid_tool_call")
    const problems = parsed.success ? turn.candidates.checkConsistency(parsed.data) : []
    const issues = parsed.success ? workspaceFeedback(problems) : parsed.validation
    const page = report(issues.map(issue => ({ ...issue, ...proposalFeedback(args, issue) })),
        turn.tools.pageBytes, problems.length > issues.length)
    if (issues.length) turn.options.journal?.diagnostic(turn, "check", problems.length
        ? problems.flatMap(problem => workspaceFeedback([problem])) : issues, "check_workspace")
    turn.tools.accountInspection(page)
    turn.options.record?.({ kind: "decision", reason: "static_check", tool: "check_workspace", issues: issues.length })
    // A title change cannot resolve a broken query. Use the same dependency
    // identity as submission, in a separate namespace that never rejects one.
    const proposal = { kind: "call", tool: "propose_workspace", args } as const
    const inputKey = issues.length ? rejectedProposalInput(proposal, issues) : args
    const outcome = issues.map(({ code, path, stage }) => ({ code, path, stage }))
    if (!turn.budget.attempt(["check_workspace", inputKey], outcome, rejectionContext(turn, progress, proposal, issues)))
        throw aiFailure("ai_no_progress")
    const subject = progress.corrections.subject({ tool: "check_workspace", args })
    if (issues.length) progress.corrections.reject("check_workspace", issues, { probe: true, subject })
    else progress.corrections.passed("check_workspace", { probe: true, subject })
    progress.workspaceCheck = page
    turn.failures.resolveLookup("check_workspace", progress)
}
