import { taskReportSchema, taskSubmissionSchema, taskUpdateSchema, type TaskProgress } from "../../shared/schemas/task-progress.js"
import type { Turn } from "./turn-state.js"
import { parseToolInput, type Feedback } from "./validation-feedback.js"

type Outcome = { report: TaskProgress; validation?: never } | { validation: Feedback[]; report?: never }

// Only a draft can replace the outstanding list. Otherwise apply changes to
// the current group. A reminder never certifies work or reopens a user hold.
export function submitProgress(turn: Turn, input: unknown, standalone = false): Outcome {
    function failed(validation: Feedback[]): Outcome {
        if (standalone) return { validation }
        return { validation: validation.map(issue => ({ ...issue, path: ["taskProgress", ...issue.path] })) }
    }
    const replace = !standalone && !!turn.candidates?.accepted
    const parsed = parseToolInput(replace ? taskSubmissionSchema : taskUpdateSchema, input)
    if (!parsed.success) return failed(parsed.validation)
    const changes = parsed.data.items
    const ids = new Set(changes.map(i => i.id))
    const prior = turn.priorTaskProgress?.items ?? []
    // Dialogue text may contain unrelated or redacted tasks. Never turn such
    // text into an authoritative entry or a recipient of an unrelated update.
    const continuing = prior.some(item => item.id && ids.has(item.id))
    const held = (status?: string): status is "paused" | "cancelled" => status === "paused" || status === "cancelled"
    const current = turn.taskProgress ?? turn.resumed?.progress
    const previous = current ?? (continuing || !changes.length ? taskReportSchema.safeParse({ items: prior }).data : undefined)
    // A redacted sibling makes the full report unusable, but it cannot release
    // holds on other items. Keep only their public identity and held status.
    const items: TaskProgress["items"] = previous?.items ?? (continuing || !changes.length ? prior.flatMap(({ id, requirement, status }) =>
        id && requirement && held(status) ? [{ id, requirement, status }] : []) : [])
    const retained = items.filter(item => !ids.has(item.id) && (!replace || held(item.status)))
    for (const item of retained) ids.add(item.id)
    for (const [index, change] of changes.entries()) {
        const existing = items.find(item => item.id === change.id)
        const invalid = (key: string, reason: string) => failed([{
            code: "invalid_reference", path: ["items", index, key], reason,
        }])
        if (existing && held(existing.status) && change.status !== existing.status)
            return invalid("status", "暂停或取消的事项不能通过待办更新重新启动。")
        change.requirement ??= existing?.requirement
        if (!change.requirement) return invalid("requirement", "新增待办需要需求说明。")
        if (existing && existing.requirement !== change.requirement)
            return invalid("requirement", "原事项的需求不能由待办更新替换，新增待办请使用独立 ID。")
        if (existing?.dependsOn) change.dependsOn ??= existing.dependsOn.filter(id => ids.has(id))
    }
    const carried = retained.map(item => item.dependsOn ? { ...item, dependsOn: item.dependsOn.filter(id => ids.has(id)) } : item)
    const report = parseToolInput(taskReportSchema, { items: [...changes, ...carried] })
    return report.success ? { report: report.data } : failed(report.validation)
}
