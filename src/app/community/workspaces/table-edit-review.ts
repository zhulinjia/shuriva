import { columnChanges, tableFormatLabels as columnFormats } from "@shared/table-presentation"
import { displayChanges } from "@shared/display-plan/document"
import type { TableTone } from "@shared/schemas/workspace-blocks/table-format"
import type { WorkspaceDocument, WorkspaceTableColumn } from "@shared/schemas/workspace"

const tones: Record<TableTone, string> = {
    gray: "灰色", blue: "蓝色", green: "绿色", red: "红色", orange: "橙色", gold: "金色", purple: "紫色",
}

export function describeColumnStyle(previous?: WorkspaceTableColumn, column?: WorkspaceTableColumn) {
    const changes: string[] = []
    if (JSON.stringify(previous?.rules ?? []) !== JSON.stringify(column?.rules ?? [])) {
        const colors = [...new Set(column?.rules?.map((item) => tones[item.color]))]
        const action = previous?.rules?.length ? "更新" : "新增"
        changes.push(colors.length ? action + "条件样式（" + colors.join("、") + "标记）" : "移除条件样式")
    }
    if (JSON.stringify(previous?.dictionary ?? []) !== JSON.stringify(column?.dictionary ?? [])) {
        changes.push(column?.dictionary?.length ? "更新字典映射" : "移除字典映射")
    }
    return changes
}

export function reviewColumns(title: string, previous: WorkspaceTableColumn[] = [], current: WorkspaceTableColumn[] = []) {
    const before = new Map(previous.map((column) => [column.field, column]))
    const after = new Map(current.map((column) => [column.field, column]))
    const changes: string[] = []
    for (const field of new Set([...before.keys(), ...after.keys()])) {
        const prior = before.get(field)
        const next = after.get(field)
        const label = prior?.label ?? field
        const newLabel = next?.label ?? field
        const format = columnFormats[prior?.format ?? "plain"]
        const newFormat = columnFormats[next?.format ?? "plain"]
        const details = []
        if (label !== newLabel) details.push(`标题从「${label}」改为「${newLabel}」`)
        if (format !== newFormat) details.push(`格式从${format}改为${newFormat}`)
        details.push(...describeColumnStyle(prior, next))
        details.push(...columnChanges(prior && { ...prior, rules: undefined, dictionary: undefined },
            next && { ...next, rules: undefined, dictionary: undefined }))
        if (details.length) changes.push(`「${title}」的列「${field}」${details.join("，")}`)
    }
    return changes
}

// Describe the visual effect without replaying private rule conditions or dictionary entries.
export function styleChanges(before: WorkspaceDocument, after: WorkspaceDocument) {
    const changes: string[] = []
    for (const table of after.components) {
        if (table.type !== "table") continue
        const original = before.components.find((item) => item.id === table.id)
        if (original?.type !== "table") continue
        const old = new Map(original.columns?.map((column) => [column.field, column]))
        const next = new Map(table.columns?.map((column) => [column.field, column]))
        for (const field of new Set([...old.keys(), ...next.keys()])) {
            const previous = old.get(field)
            const column = next.get(field)
            const target = "「" + table.title + "」的「" + (column?.label ?? previous?.label ?? field) + "」列"
            const details = describeColumnStyle(previous, column)
            if (details.length) changes.push(target + details.join("，"))
        }
    }
    return changes
}

export function losesTableSettings(before: WorkspaceDocument, after: WorkspaceDocument) {
    const changes = displayChanges(before, after)
    if (changes?.columns.some(({ priorIds, nextIds }) => priorIds.some((id) => !nextIds.includes(id)))) return true
    return before.components.some((item) => {
        if ("views" in item && item.views?.length) {
            const next = after.components.find((component) => component.id === item.id)
            if (!next || !("views" in next) || !next.views || next.views.length < item.views.length) return true
        }
        return false
    })
}
