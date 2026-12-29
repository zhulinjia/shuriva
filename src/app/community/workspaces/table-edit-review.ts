import { columnChanges } from "@shared/table-presentation"
import type { WorkspaceDocument, WorkspaceTableColumn } from "@shared/schemas/workspace"

export function reviewColumns(title: string, previous: WorkspaceTableColumn[] = [], current: WorkspaceTableColumn[] = []) {
    const before = new Map(previous.map((column) => [column.field, column]))
    const after = new Map(current.map((column) => [column.field, column]))
    const changes: string[] = []
    for (const field of new Set([...before.keys(), ...after.keys()])) {
        const prior = before.get(field)
        const next = after.get(field)
        const label = prior?.label ?? field
        const newLabel = next?.label ?? field
        const details = []
        if (label !== newLabel) details.push(`标题从「${label}」改为「${newLabel}」`)
        details.push(...columnChanges(prior, next))
        if (details.length) changes.push(`「${title}」的列「${field}」${details.join("，")}`)
    }
    return changes
}

export function losesTableSettings(before: WorkspaceDocument, after: WorkspaceDocument) {
    return before.components.some((item) => {
        if ("views" in item && item.views?.length) {
            const next = after.components.find((component) => component.id === item.id)
            if (!next || !("views" in next) || !next.views || next.views.length < item.views.length) return true
        }
        return false
    })
}
