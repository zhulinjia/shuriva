import type { TurnBudget } from "./model-budget.js"
import { compactTargets } from "./workspace-targets.js"
import type { TurnResults } from "./turn-results.js"
import { deferredRead, historyItems, isReadTool, metadataRead } from "./turn-reads.js"
import type { Candidates } from "./candidates.js"
import type { Call, Progress, Turn } from "./turn-state.js"

import { rejectedInput } from "./validation-feedback.js"
import { deliverySchema } from "./schemas/delivery.js"
import { taskProgressSchema } from "../../shared/schemas/task-progress.js"

function size(value: object) {
    return Buffer.byteLength(JSON.stringify(value))
}

// Leave room for the next decision's mandatory context. A prior page can be
// recalled, but non-read receipts and the request itself cannot be truncated.
export function requiredContextBytes(prompt: object, budget: TurnBudget, workspace: boolean) {
    const results = "results" in prompt && Array.isArray(prompt.results) ? prompt.results.map(item => deferredRead(item)) : []
    return projectStep({ ...prompt, results }, undefined, budget, true, workspace).bytes
}

// The full selected batch must fit before creating evidence or inspection
// handles. A cached page can differ from a fresh preview under a tighter limit.
export function checkDatasetBatch(turn: Turn, calls: Call[], progress: Progress) {
    if (calls.length < 2) return
    let room = turn.tools.readRoom
    let output = turn.tools.remainingOutput
    const selected = new Set<string>()
    for (const call of calls) {
        const ref = progress.reads.find(metadataRead(call.tool, call.args, progress.onlySource))?.ref
        if (ref) {
            if (selected.has(ref)) continue
            selected.add(ref)
            room -= progress.results.restoreBytes(ref)
        } else {
            const page = turn.tools.previewRead(call.tool, call.args, output)
            if (!page) continue
            const bytes = size(page)
            output -= bytes
            if (bytes > turn.budget.limits.toolOutputBytes || output < 0 || !page.ok &&
                (page.code === "output_limit" || page.validation?.some(issue => issue.code === "too_big"))) {
                throw rejectedInput([{ tool: call.tool, path: ["calls"], code: "too_big",
                    reason: "本批资料将超出工具结果额度，整批未执行。请减少资料或使用精简结构。" }])
            }
            if (page.ok) room -= size({ ref: "r" + Number.MAX_SAFE_INTEGER, tool: call.tool, data: page.data }) + 1
        }
        if (room < 0) throw rejectedInput([{
            tool: call.tool, path: ["calls"], code: "too_big",
            reason: "本批资料合计过大，尚未读取。请按当前任务需要选取更少的表、能力或分页，分次读取。",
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
export function projectStep(prompt: object, results: TurnResults | undefined, budget: TurnBudget, minimal: boolean, workspace: boolean) {
    const sourceBytes = size(prompt)
    const limit = Math.min(budget.limits.promptKiB * 1024, budget.remainingInputBytes)
    const project = (tight: boolean) => {
        // Private decisions can shed optional directories without making their
        // observations eligible for recall or registering a new read.
        const view: Record<string, unknown> = { ...prompt }
        if (tight) {
            // Optional discovery hints can be reacquired. Never truncate a
            // statement, current instruction, task list, validation or receipt.
            delete view.directory
            compactProgress(view)
            if (workspace) {
                compactTargets(view)
                delete view.boundColumns
                if (Array.isArray(view.queries)) {
                    view.queries = view.queries.map(query => ({ id: query.id, datasourceId: query.datasourceId }))
                }
                if (view.fields) {
                    delete view.fields
                    view.fieldsUnavailable = "按 queryId 调用 describe_workspace 读取需要的字段。"
                }
            }
            if (Array.isArray(view.dialogue) && view.dialogue.length > 2 && view.historySize) {
                view.dialogue = [view.dialogue[0], view.dialogue.at(-1)]
            }
        }
        if (results) {
            // Short turns can keep their working set in view. As the number
            // of pages grows, limit repeated transmission of old material.
            // This soft share never removes a newly requested page.
            const room = limit - size({ ...view, results: [] })
            const pages = results.observations().filter(item => isReadTool(item.tool)).length
            view.results = results.window(room / Math.max(1, pages), tight)
        }
        return { view, bytes: size(view), sourceBytes, tight, deferred: results?.deferred ?? 0 }
    }
    const first = project(minimal)
    return !minimal && first.bytes > limit ? project(true) : first
}
