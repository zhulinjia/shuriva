import type { WorkspaceQuery, WorkspaceTableColumn } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { indexLookupFields } from "../shared/lookup-fields.js"
import { cellContent, type DisplayPage } from "../table/cells/display-page.js"
import { formatCellText } from "../table/cells/format-value.js"

export type RecordPage = ReturnType<typeof recordPage>
export function recordPage(rows: WorkspaceQueryRow[], query: WorkspaceQuery, columns: readonly WorkspaceTableColumn[], decisions: DisplayPage) {
    const lookup = indexLookupFields(query.fields, query.lookup)
    const visible = new Map(columns.map(c => [c.field, c]))
    const cell = (index: number, field: string) => {
        const row = rows[index]
        const column = visible.get(field)
        if (!row || !column) return
        const decision = cellContent(row, column, lookup, decisions.get(field)?.[index])
        if (decision.kind === "error") return
        if (decision.kind === "text") return { text: decision.value, value: undefined }
        const value = row[field]
        return { text: formatCellText(value, column, row), value }
    }
    // Only expose a page-local ordinal. Display replacements must never reveal
    // a protected axis value, even when two distinct groups use the same label.
    const identities = new Map<string, number>()
    function group(index: number, field: string) {
        const row = rows[index]
        if (!row || !visible.has(field) || !Object.hasOwn(row, field)) return
        const key = JSON.stringify([field, row[field]])
        if (!identities.has(key)) identities.set(key, identities.size)
        return identities.get(key)
    }
    return { columns, visible, cell, group, indices: rows.map((_, i) => i) }
}

export function pivotAxes(page: RecordPage) {
    const groups = new Map<string, number>()
    const labels = new Map<number, string>()
    return (index: number, field: string) => {
        const cell = page.cell(index, field)
        const id = page.group(index, field)
        if (!cell || id === undefined) return
        const label = JSON.stringify([field, cell.text])
        if ((groups.has(label) && groups.get(label) !== id) || (labels.has(id) && labels.get(id) !== label)) return
        groups.set(label, id)
        labels.set(id, label)
        return cell.text
    }
}

// Parent IDs may be missing, duplicated, self-referential or cyclic. Never drop or repeat a row.
export function forest(page: RecordPage, idField: string, parentField: string) {
    const key = (value: unknown) => typeof value === "number" || typeof value === "string" && value !== "" ? value : undefined
    const ids = new Map<string | number, number | null>()
    for (const index of page.indices) {
        const id = key(page.cell(index, idField)?.value)
        if (id !== undefined) ids.set(id, ids.has(id) ? null : index)
    }
    const children = new Map<number, number[]>()
    const roots: number[] = []
    let incomplete = false
    for (const index of page.indices) {
        const parentKey = key(page.cell(index, parentField)?.value)
        const parent = parentKey == null ? undefined : ids.get(parentKey)
        if (parent == null || index === parent) {
            roots.push(index)
            if (parentKey != null) incomplete = true
        } else children.set(parent, [...(children.get(parent) ?? []), index])
    }
    const visited = new Set<number>()
    function visit(index: number, level: number): { index: number; children: ReturnType<typeof visit>[] } {
        visited.add(index)
        const nodes = []
        for (const child of children.get(index) ?? []) {
            if (visited.has(child) || level >= 24) { incomplete = true; continue }
            nodes.push(visit(child, level + 1))
        }
        return { index, children: nodes }
    }
    const items = roots.map(root => visit(root, 0))
    for (const index of page.indices) if (!visited.has(index)) {
        incomplete = true
        items.push(visit(index, 0))
    }
    return { items, incomplete }
}
