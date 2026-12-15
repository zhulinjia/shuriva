import { DisplayPageBudget } from "@shared/display-plan/evaluate"
import type { DisplayRule } from "@shared/schemas/workspace-blocks/display-plan"
import type { WorkspaceQuery, WorkspaceTableColumn } from "@shared/schemas/workspace"
import type { BlockResult } from "../../shared/types.js"
import { displayPage, displayPageIssue } from "../cells/display-page.js"

export function previewDisplayRules(
    columns: readonly WorkspaceTableColumn[], column: WorkspaceTableColumn,
    query: WorkspaceQuery, result: BlockResult & { retained?: boolean }, target?: DisplayRule,
) {
    if (result.status === "error") return { hint: "本页查询失败，重试后可查看命中数。" }
    if (result.status !== "ready" || result.pending || result.refreshing || result.retained) {
        return { hint: "本页数据尚未就绪，暂不统计。" }
    }
    if (!result.rows.length) return { hint: "本页暂无数据，尚未验证实际效果。" }
    const { field, displayPlan } = column
    if (!displayPlan) return {}
    const proposed = columns.map((item) => item.field === field ? column : item)
    const budget = new DisplayPageBudget()
    const page = displayPage(proposed, result.rows, query.lookup, undefined, query.fields, budget)
    const error = displayPageIssue(proposed, page, field)
    if (error) return { error }
    if (column.hidden) return { hint: "此列已隐藏，显示后可查看命中数。" }
    const decisions = page.get(field)
    if (!decisions) return { error: "本页有数据无法处理，请检查字段和条件。" }
    const counts = new Map<string, number>()
    for (const item of decisions) {
        if (item.kind === "text") counts.set(item.ruleId, (counts.get(item.ruleId) ?? 0) + 1)
    }
    if (!target) return { counts }
    const earlier = new Set(displayPlan.rules.slice(0, displayPlan.rules.findIndex((item) => item.id === target.id)).map((item) => item.id))
    const rows = result.rows.filter((_, i) => {
        const item = decisions[i]
        return item?.kind === "text" && earlier.has(item.ruleId)
    })
    if (!rows.length) return { counts }
    // Diagnostics may use only what remains after the actual whole-page rendering.
    const single = { field, displayPlan: { version: 1 as const, rules: [target] } }
    const matches = displayPage([single], rows, query.lookup, undefined, query.fields, budget).get(field)
    if (!matches || matches.some((item) => item.kind === "error")) {
        return { counts, hint: "本页处理量较大，未检查前序规则重叠。" }
    }
    const overlap = matches.filter((item) => item.kind === "text").length
    return { counts, hint: overlap ? "另有 " + overlap + " 条由前序规则优先显示。" : undefined }
}
