import type { WorkspaceTableColumn as Column } from "@shared/schemas/workspace"

export type ColumnPosition = { column: Column; width: number; left?: number; right?: number }

export const selectionWidth = 44
export const defaultColumnWidth = 152

// Keep space for at least one scrollable value. On narrow screens the data columns unpin first.
export function tableGeometry(visible: readonly Column[], available: number, leading: boolean, actions: boolean) {
    const leadingWidth = leading ? selectionWidth : 0
    const actionsWidth = actions ? 124 : 0
    const fixedWidth = leadingWidth + actionsWidth
    const slots: ColumnPosition[] = visible.map((column) => ({ column, width: column.width ?? defaultColumnWidth }))
    const required = slots.reduce((sum, cell) => sum + cell.width, fixedWidth)
    const flexible = slots.filter(({ column }) => column.width === undefined)
    let spare = Math.max(0, available - required)
    for (const [i, cell] of flexible.entries()) {
        const extra = Math.floor(spare / (flexible.length - i))
        spare -= extra
        cell.width += extra
    }
    const width = slots.reduce((sum, cell) => sum + cell.width, fixedWidth)
    const stickyActions = available >= fixedWidth + 144
    const pinned = slots.filter(({ column }) => column.pin === "left" || column.pin === "right")
    const stickyData = available >= fixedWidth + 112 + pinned.reduce((sum, cell) => sum + cell.width, 0)
    if (stickyData) {
        let left = leadingWidth
        let right = actionsWidth
        for (const cell of slots) {
            if (cell.column.pin === "left") {
                cell.left = left
                left += cell.width
            }
        }
        for (const cell of [...slots].reverse()) {
            if (cell.column.pin === "right") {
                cell.right = right
                right += cell.width
            }
        }
    }
    return { width, leadingWidth, actionsWidth, stickyActions, slots }
}

export function groupHeaders(slots: ColumnPosition[]) {
    if (!slots.some(({ column }) => column.group)) return []
    const groups: { field: string; title?: string; pin?: Column["pin"]; count: number; width: number; left?: number; right?: number }[] = []
    for (const { column: { field, group, pin }, left, right, width } of slots) {
        const previous = groups.at(-1)
        if (previous && group === previous.title && (pin ?? "none") === (previous.pin ?? "none")) {
            previous.count++
            previous.width += width
            previous.right = right
        } else {
            groups.push({ field, title: group, count: 1, pin, width, left, right })
        }
    }
    return groups
}
