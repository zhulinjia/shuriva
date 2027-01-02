import type { ToolSet } from "ai"
import type { Progress, Turn } from "./turn-state.js"
import { supportsCheckpoint } from "./decision-capabilities.js"
import { memoryTools, planningTools } from "./tools/planning.js"
import { privateDecision } from "./turn-privacy.js"
import { correctionTools } from "./proposal-store.js"
import { inspectionTools } from "./proposal-inspection.js"
import { workspaceCheckTools } from "./workspace-check.js"

// Immediate edits and script tickets bind to the original editor. Once a draft
// exists, cumulative proposals own the changes and any deferred script targets.
export function resolveStepTools(turn: Turn, progress: Progress) {
    const { tools, candidates, checkpoint } = turn
    const { proposals } = progress
    const repair = proposals.active
    const offered: ToolSet = {}
    if (!tools.remainingCalls || candidates.accepted) return { offered }
    const available = tools.forStep(!!checkpoint)
    if (turn.workingMemory && !turn.privateContext && !privateDecision(turn)) Object.assign(offered, memoryTools)
    const planning = !checkpoint && available.propose_workspace && turn.planning
    if (planning) Object.assign(offered, planningTools("plan", !!turn.transformPlan))
    for (const [name, tool] of Object.entries(available)) {
        if (checkpoint && !supportsCheckpoint(name)) continue
        offered[name] = tool
    }
    if (repair && offered[repair.original.tool] && (repair.editable.length || repair.objects.length ||
        (repair.layout?.edits?.length || repair.bindings.length || repair.renames.length) && !turn.privateContext && !privateDecision(turn)))
        Object.assign(offered, correctionTools)
    if (repair?.original.tool === "propose_workspace" && offered.propose_workspace && !turn.privateContext && !privateDecision(turn))
        Object.assign(offered, inspectionTools)
    if (offered.propose_workspace && !turn.privateContext && !privateDecision(turn))
        Object.assign(offered, workspaceCheckTools)
    return { planning, offered }
}

