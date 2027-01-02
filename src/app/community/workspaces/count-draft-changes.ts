import { layoutChanges } from "@shared/layout-changes"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { describePeriod } from "@shared/calendar-days"
import { getCountDisplayView } from "@/components/workspace-blocks/count/count-display-registry"
import { describeFilters, describeValue } from "@/components/workspace-blocks/shared/query-description"

type CountComponent = Extract<WorkspaceDocument["components"][number], { type: "count" }>

export function countDraftChanges(before: CountComponent, after: CountComponent) {
    const changes: string[] = []
    if (before.title !== after.title) changes.push(`标题从「${before.title}」改为「${after.title}」`)
    if (before.display?.type !== after.display?.type) {
        changes.push(`展示类型从 ${before.display?.type ?? "普通计数"} 改为 ${after.display?.type ?? "普通计数"}`)
    }
    const previous = before.display?.props ?? {}
    const next = after.display?.props ?? {}
    const labels = getCountDisplayView(after.display?.type ?? before.display?.type ?? "")?.propertyLabels
    for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
        if (JSON.stringify(previous[key]) !== JSON.stringify(next[key])) {
            changes.push(`${labels?.[key] ?? key}从 ${describeValue(previous[key])} 改为 ${describeValue(next[key])}`)
        }
    }
    const priorFilters = describeFilters(before.filters)
    const nextFilters = describeFilters(after.filters)
    if (priorFilters !== nextFilters) changes.push(`卡片专属筛选从「${priorFilters}」改为「${nextFilters}」`)
    const period = describePeriod(after.period)
    if (describePeriod(before.period) !== period) changes.push(`统计时段从「${describePeriod(before.period)}」改为「${period}」`)
    return changes
}

export function selectedCountFeedback(previous: WorkspaceDocument, draft: WorkspaceDocument, targetId: string) {
    const before = previous.components.find((component) => component.id === targetId)
    const after = draft.components.find((component) => component.id === targetId)
    if (before?.type !== "count" || after?.type !== "count") return "请检查工作台预览。"
    const changes = [...countDraftChanges(before, after), ...layoutChanges(previous, draft)]
    if (!changes.length) return `「${after.title}」的设置与修改前相同。`
    const page = after.pageFilters?.map(({ label }) => label) ?? []
    const scope = page.length ? `本卡继续使用页面筛选「${page.join("、")}」。` : ""
    return `「${after.title}」预览已更新。\n${changes.join("。\n")}。\n此次修改只应用到本卡。${scope}`
}
