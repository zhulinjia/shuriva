import type { TurnBudget } from "./model-budget.js"
import type { TurnResults } from "./turn-results.js"
import { historyItems } from "./turn-reads.js"
import type { Candidates } from "./candidates.js"
import type { Call, Turn } from "./turn-state.js"
import { describeDataset } from "./tools/describe-dataset.js"
import { rejectedInput } from "./validation-feedback.js"
import { deliverySchema } from "./schemas/delivery.js"
import { taskProgressSchema } from "../../shared/schemas/task-progress.js"

function size(value: object) {
    return Buffer.byteLength(JSON.stringify(value))
}

// A new field page must be shown before its bindings can be used. Estimate
// multi-page reads from the authorized snapshot before creating any evidence
// or inspection handles. The actual serialized request is still checked.
export function checkDatasetBatch(turn: Turn, calls: Call[], room: number) {
    if (calls.length < 2) return
    for (const call of calls) {
        if (call.tool !== "describe_dataset") continue
        const page = describeDataset.execute(describeDataset.inputSchema.parse(call.args), {
            getDataset: (id, table) => turn.scope.getDataset(id, table),
        })
        if (!page.ok) continue
        room -= size(page.data)
        if (room < 0) throw rejectedInput([{
            tool: call.tool, path: ["calls"], code: "too_big",
            reason: "本批字段结构合计过大，尚未读取。请按当前任务需要选取更少的表或分页，分次读取。",
        }])
    }
}

// A directory, a deferred page or a locally rejected serialization cannot
// establish evidence for an unchanged binding. Use the final view only.
export function recordPresentedQueries(candidates: Candidates, view: object) {
    candidates.recordVisibleQueries(view)
    if ("dialogue" in view) candidates.recordHistory(view.dialogue)
    if ("results" in view && Array.isArray(view.results)) {
        for (const item of view.results) {
            if (item.tool === "describe_workspace") candidates.recordVisibleQueries(item.data)
            candidates.recordHistory(historyItems(item.tool, item.data))
        }
    }
}

// Keep the full text once, in delivery. The progress copy can omit only
// exact matches, never a changed instruction, dependency, reason or proof.
function compactProgress(view: Record<string, unknown>) {
    if (!view.delivery || !view.taskProgress) return
    const delivery = deliverySchema.safeParse(view.delivery)
    const report = taskProgressSchema.safeParse(view.taskProgress)
    if (!delivery.success || !report.success) return
    const requirements = new Map(delivery.data.requirements.map(item => [item.id, item.requirement]))
    const items = report.data.items.map(item => {
        if (requirements.get(item.id) !== item.requirement) return item
        const { requirement: _text, ...status } = item
        return status
    })
    const compact = { ...report.data, items, note: "省略的 requirement 按同一 id 从 delivery.requirements 读取。" }
    if (size(compact) < size(report.data)) view.taskProgress = compact
}

// Separate the transport window from the authoritative records used by
// validation, delivery, citations and the progress checker.
export function projectStep(prompt: object, results: TurnResults, budget: TurnBudget, minimal: boolean, workspace: boolean) {
    const sourceBytes = size(prompt)
    const limit = budget.limits.promptKiB * 1024
    const window = Math.min(limit, budget.remainingInputBytes) / 8
    const project = (tight: boolean) => {
        const view: Record<string, unknown> = { ...prompt, results: results.window(window, tight) }
        if (tight) {
            // Optional discovery hints can be reacquired. Never truncate a
            // statement, current instruction, task list, validation or receipt.
            delete view.directory
            compactProgress(view)
            if (workspace && Array.isArray(view.queries)) {
                view.queries = view.queries.map(query => ({ id: query.id, datasourceId: query.datasourceId }))
                if (view.fields) {
                    delete view.fields
                    view.fieldsUnavailable = "按 queryId 调用 describe_workspace 读取需要的字段。"
                }
            }
            if (Array.isArray(view.dialogue) && view.dialogue.length > 2 && view.historySize) {
                view.dialogue = [view.dialogue[0], view.dialogue.at(-1)]
            }
        }
        return { view, bytes: size(view), sourceBytes, tight, deferred: results.deferred }
    }
    const first = project(minimal)
    return !minimal && first.bytes > limit ? project(true) : first
}
