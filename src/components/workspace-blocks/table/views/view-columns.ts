import type { WorkspaceTableColumn } from "@shared/schemas/workspace"
import type { TableView } from "@shared/schemas/workspace-blocks/table-views"
import type { TableQueryParams } from "@shared/schemas/table-query"

export function captureView(
    name: string, fields: readonly string[], columns: readonly WorkspaceTableColumn[], params?: TableQueryParams,
): TableView {
    const output = new Set(fields)
    const layout = columns.filter(({ field }) => output.has(field))
        .map(({ field, width, pin, hidden, align, wrap }, order) => ({ field, width, pin, hidden, align, wrap, order }))
    const { pageSize, sorts, search, where } = params ?? {}
    return {
        name: name.trim(),
        columns: layout,
        ...(pageSize || sorts || search || where ? { options: { pageSize, sorts, search, where } } : {}),
    }
}

export function applyViewColumns(columns: readonly WorkspaceTableColumn[] | undefined, view?: TableView) {
    if (!view) return columns
    const merged = new Map(columns?.map((item) => [item.field, item]))
    for (const { field, order, width, pin, hidden, align, wrap } of view.columns) {
        // Explicit undefined drops a newer default without wiping unrelated formatting.
        merged.set(field, { ...merged.get(field), field, order, width, pin, hidden, align, wrap })
    }
    return [...merged.values()]
}
