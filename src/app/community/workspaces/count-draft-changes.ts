import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import { getCountDisplayView } from "./displays/count-display-registry"

type CountComponent = Extract<WorkspaceDocument["components"][number], { type: "count" }>

const operators = { eq: "=", ne: "≠", gt: ">", gte: "≥", lt: "<", lte: "≤", contains: "包含" }

function displayValue(value: unknown): string {
    if (value === undefined) return "未设置"
    if (value === null) return "空值"
    return typeof value === "string" ? `“${value}”` : JSON.stringify(value)
}

function describeFilters(filters: WorkspaceQuery["filters"] = []) {
    return filters.map(({ field, operator, value }) => `${field} ${operators[operator]} ${displayValue(value)}`).join(" 且 ") || "无"
}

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
            changes.push(`${labels?.[key] ?? key}从 ${displayValue(previous[key])} 改为 ${displayValue(next[key])}`)
        }
    }
    const priorFilters = describeFilters(before.filters)
    const nextFilters = describeFilters(after.filters)
    if (priorFilters !== nextFilters) changes.push(`卡片专属筛选从「${priorFilters}」改为「${nextFilters}」`)
    return changes
}

export function selectedCountFeedback(previous: WorkspaceDocument, draft: WorkspaceDocument, targetId: string) {
    const before = previous.components.find((component) => component.id === targetId)
    const after = draft.components.find((component) => component.id === targetId)
    if (before?.type !== "count" || after?.type !== "count") return "请检查工作台预览。"
    const changes = countDraftChanges(before, after)
    if (!changes.length) return `「${after.title}」的设置与修改前相同。`
    const binding = after.filtersFrom
    const table = draft.components.find((component) => component.id === binding?.tableId)
    const shared = table?.type === "table" && "controls" in table
        ? table.controls?.filter(({ id }) => binding?.controlIds.includes(id)).map(({ label }) => label)
        : undefined
    const scope = shared?.length ? `本卡继续跟随共享筛选「${shared.join("、")}」。` : ""
    return `「${after.title}」预览已更新。\n${changes.join("。\n")}。\n此次修改只应用到本卡。${scope}`
}
