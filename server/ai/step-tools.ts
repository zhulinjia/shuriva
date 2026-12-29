import type { ToolSet } from "ai"
import type { Progress, Turn } from "./turn-state.js"
import { isReadTool } from "./turn-reads.js"
import { planningTools } from "./tools/planning.js"
import { correctionTools } from "./proposal-store.js"

// Immediate edits and script tickets bind to the original editor. Once a draft
// exists, cumulative proposals own the changes and any deferred script targets.
function supportsCheckpoint(tool: string) {
    return isReadTool(tool) || tool === "propose_workspace" || tool === "update_task_progress" ||
        tool === "replan" || tool === "validate_query" || tool === "inspect_field"
}

export function resolveStepTools(turn: Turn, progress: Progress) {
    const { tools, candidates, checkpoint } = turn
    const { editPlan, proposals } = progress
    const repair = proposals.active
    const offered: ToolSet = {}
    if (!tools.remainingCalls || candidates.accepted) return { offered }
    const available = tools.forStep(editPlan)
    const planning = !checkpoint && available.propose_workspace && turn.planning
    if (planning) Object.assign(offered, planningTools("plan", !!turn.transformPlan))
    for (const [name, tool] of Object.entries(available)) {
        if (checkpoint && !supportsCheckpoint(name)) continue
        offered[name] = tool
    }
    if (repair && offered[repair.original.tool] && (repair.editable.length || repair.objects.length))
        Object.assign(offered, correctionTools)
    // A subsequent proposal has its editPlan already. Keep the authorized
    // references for changing approaches without resending the editor.
    const targets = editPlan && planning && Object.fromEntries(Object.entries(planning).filter(([key]) =>
        key === "targetCatalog" || key === "transformTargets"))
    return { planning: !editPlan && planning, targets, offered }
}

