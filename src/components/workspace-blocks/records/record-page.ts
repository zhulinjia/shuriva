import { displayText, isDisplayResult } from "@shared/transform-result"
import type { WorkspaceQuery, WorkspaceTableColumn } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { cellContent, decisionAt, type DisplayPage } from "../table/cells/display-page.js"

export type RecordPage = ReturnType<typeof recordPage>
export function recordPage(rows: WorkspaceQueryRow[], _query: WorkspaceQuery, columns: readonly WorkspaceTableColumn[],
    decisions: DisplayPage) {
    const visible = new Map(columns.map(c => [c.field, c]))
    function cell(index: number, field: string) {
        const column = visible.get(field)
        const row = rows[index]
        if (!column || !row) return
        const decision = cellContent(row, column, decisionAt(decisions, field, index))
        if (decision.kind === "error") return
        return { text: decision.value, appearance: decision.appearance }
    }
    function derived(field: string, raw: string) {
        if (!visible.has(field)) return
        if (!decisions.has(field)) return { text: raw }
        const first = decisionAt(decisions, field, 0)
        if (first?.kind !== "text" || first.deadline == null || !(performance.now() < first.deadline)) return
        const value = first.derived?.get(raw)
        if (value === undefined) return
        return { text: displayText(value), appearance: isDisplayResult(value) ? value : undefined }
    }
    // Structural comparisons and aggregation operate on authorized inputs, never on script labels.
    function input(index: number, field: string) {
        const row = rows[index]
        if (row && visible.has(field) && Object.hasOwn(row, field)) return row[field]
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
    return { columns, visible, cell, input, group, derived, scripted: (field: string) => decisions.has(field), indices: rows.map((_, i) => i) }
}

// Parent IDs may be missing, duplicated, self-referential or cyclic. Never drop or repeat a row.
export function forest(page: RecordPage, idField: string, parentField: string) {
    const key = (value: unknown) => typeof value === "number" || typeof value === "string" && value !== "" ? value : undefined
    const ids = new Map<string | number, number | null>()
    for (const index of page.indices) {
        const id = key(page.input(index, idField))
        if (id !== undefined) ids.set(id, ids.has(id) ? null : index)
    }
    const children = new Map<number, number[]>()
    const roots: number[] = []
    let incomplete = false
    for (const index of page.indices) {
        const parentKey = key(page.input(index, parentField))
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
