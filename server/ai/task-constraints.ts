import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import type { Turn } from "./turn-state.js"

// Preserve the user's delivery boundary independently of any optional reminders.
// No draft references or actions are retained from an interrupted attempt.
export function withheldTasks(turn: Turn, report?: TaskProgress) {
    const { delivery } = turn
    if (!delivery?.allOrNothing || turn.privateContext || turn.privateTask || turn.resumed ||
        (delivery.goal !== "create" && delivery.goal !== "edit")) return
    return { goal: delivery.goal, report: report ?? turn.taskProgress } as const
}
