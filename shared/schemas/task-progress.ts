import { z } from "zod"
import { workspaceControlSchema } from "./workspace-blocks/layout.js"
import { workspaceLimits } from "../workspace-limits.js"

export const MAX_TASK_ITEMS = 40
export const MAX_TASK_EVIDENCE = 40

const summary = z.string().trim().min(1).max(200)
const taskId = z.string().trim().min(1).max(64)
const reference = z.string().min(1).max(255)
export const taskEvidenceKindSchema = z.enum([
    "component", "control", "column", "query",
    "rowEdit", "toolbarEdit", "toolbarInsert", "toolbarDelete", "insertButton", "insertForm",
    "cards", "list", "recordSections", "copy", "borrow", "chart", "metric", "count",
])
export const taskEvidenceScopeSchema = z.enum(["page", "component"])
export const taskEvidenceRoleSchema = z.enum(["title", "subtitle", "status", "emphasis", "section", "x", "y", "series", "splitBy"])
const evidenceSchema = z.strictObject({
    componentId: reference,
    kind: taskEvidenceKindSchema,
    field: reference.optional(),
    controlId: reference.optional(),
    queryId: reference.optional(),
    scope: taskEvidenceScopeSchema.optional(),
    operator: workspaceControlSchema.shape.operator.optional(),
    role: taskEvidenceRoleSchema.optional(),
    removed: z.literal(true).optional(),
})
const taskItemSchema = z.strictObject({
    id: taskId,
    requirement: summary,
    status: z.enum(["pending", "in_progress", "completed", "needs_input", "blocked", "alternative", "skipped", "paused", "cancelled"]),
    dependsOn: z.array(taskId).max(MAX_TASK_ITEMS - 1).optional(),
    componentIds: z.array(reference).min(1).max(workspaceLimits.components).optional(),
    evidence: z.array(evidenceSchema).min(1).max(MAX_TASK_EVIDENCE).optional(),
    reason: summary.optional(),
    suggestion: summary.optional(),
})

export const taskReportSchema = z.strictObject({
    items: z.array(taskItemSchema).min(1).max(MAX_TASK_ITEMS),
}).superRefine(({ items }, ctx) => {
    if (items.length > MAX_TASK_ITEMS) return
    const ids = new Set<string>()
    const dependencies = new Map(items.map(item => [item.id, item.dependsOn ?? []]))
    const visiting = new Set<string>()
    const visited = new Set<string>()
    function cyclic(id: string): boolean {
        if (visited.has(id)) return false
        if (visiting.has(id)) return true
        visiting.add(id)
        if (dependencies.get(id)?.some(cyclic)) return true
        visiting.delete(id)
        visited.add(id)
        return false
    }
    for (const [index, item] of items.entries()) {
        function issue(key: string, publicReason: string) {
            ctx.addIssue({ code: "custom", path: ["items", index, key], params: { publicReason } })
        }
        if (ids.has(item.id)) issue("id", "每个事项的 id 必须唯一。")
        ids.add(item.id)
        if (item.dependsOn && (new Set(item.dependsOn).size !== item.dependsOn.length ||
            item.dependsOn.some(id => !dependencies.has(id))))
            issue("dependsOn", "依赖必须引用本次清单中存在的事项，且不能重复。")
        if (cyclic(item.id)) {
            issue("dependsOn", "事项不能依赖自身或形成循环依赖。")
            return
        }
        if (item.status === "completed" && !item.componentIds?.length)
            issue("componentIds", "已完成事项必须引用草稿内的组件 ID。")
        if (item.evidence?.some(entry => !item.componentIds?.includes(entry.componentId)))
            issue("evidence", "证据必须引用本项 componentIds 中的组件。")
        if (["needs_input", "blocked", "alternative"].includes(item.status)) {
            if (!item.reason) issue("reason", "请说明未完成原因。")
            if (!item.suggestion) issue("suggestion", "请提供下一步指引或替代方案。")
        }
    }
})

// Concrete evidence is attached by the server from the final verified draft.
export const taskSubmissionSchema = taskReportSchema.safeExtend({
    items: z.array(taskItemSchema.omit({ evidence: true })).min(1).max(MAX_TASK_ITEMS),
})

// Only the server can mark a delivery as interrupted or restrict its history.
export const taskProgressSchema = taskReportSchema.safeExtend({
    interrupted: z.literal(true).optional(),
    privateContext: z.literal(true).optional(),
})
export type TaskProgress = z.infer<typeof taskProgressSchema>

export function isActiveTask({ status }: TaskProgress["items"][number]) {
    return status !== "completed" && status !== "skipped" && status !== "paused" && status !== "cancelled"
}

// A closed task list can still contain work the user never accepted.
export function requiresDraftReview(report: TaskProgress) {
    return !!report.interrupted || report.items.some(item => item.status !== "completed")
}

export function hasRemainingTasks(report: TaskProgress) {
    return !!report.interrupted || report.items.some(isActiveTask)
}
