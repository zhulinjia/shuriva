import { z } from "zod"

export const MAX_TASK_ITEMS = 40

const summary = z.string().trim().min(1).max(200)
const taskId = z.string().trim().min(1).max(64)
const taskItemSchema = z.strictObject({
    id: taskId,
    requirement: summary,
    status: z.enum(["pending", "in_progress", "needs_input", "blocked", "alternative", "skipped", "paused", "cancelled"]),
    dependsOn: z.array(taskId).max(MAX_TASK_ITEMS - 1).optional(),
    reason: summary.optional(),
    suggestion: summary.optional(),
})

export const taskReportSchema = z.strictObject({
    items: z.array(taskItemSchema).max(MAX_TASK_ITEMS),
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
        if (["needs_input", "blocked", "alternative"].includes(item.status)) {
            if (!item.reason) issue("reason", "请说明未完成原因。")
            if (!item.suggestion) issue("suggestion", "请提供下一步指引或替代方案。")
        }
    }
})

// An attached draft can replace an open list, including with an empty one.
// This describes remaining work only. It cannot certify an outcome.
export const taskSubmissionSchema = z.strictObject({
    items: z.array(taskItemSchema.partial({ requirement: true })).max(MAX_TASK_ITEMS)
        .describe("仅记录待办、依赖、暂停或取消。沿用 id 可省原需求。提交草稿时列出仍需处理的事项，空数组清除开放待办。"),
})

export const taskUpdateSchema = taskSubmissionSchema.extend({
    items: taskSubmissionSchema.shape.items.min(1).describe("补充或更新待办，沿用 id 时可省略原需求和未变依赖。"),
})

// Only the server can mark a delivery as interrupted or restrict its history.
export const taskProgressSchema = taskReportSchema.safeExtend({
    interrupted: z.literal(true).optional(),
    privateContext: z.literal(true).optional(),
})
export type TaskProgress = z.infer<typeof taskProgressSchema>

export function isActiveTask({ status }: TaskProgress["items"][number]) {
    return status !== "skipped" && status !== "paused" && status !== "cancelled"
}

export function requiresDraftReview(report: TaskProgress) {
    return !!report.interrupted || report.items.length > 0
}

export function hasRemainingTasks(report: TaskProgress) {
    return !!report.interrupted || report.items.some(isActiveTask)
}
