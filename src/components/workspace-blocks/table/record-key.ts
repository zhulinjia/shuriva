import { isSelectableRowKey } from "@shared/schemas/workspace"
import type { BlockConfig } from "../shared/types.js"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"

export function recordKey(row: WorkspaceQueryRow, field?: string) {
    if (!field || !Object.hasOwn(row, field)) return
    const key = row[field]
    if (isSelectableRowKey(key)) return key
}

// Keep raw keys in query bindings, never in auxiliary labels after a display rule replaces the value.
export function hasDisplayOverride(component: BlockConfig<"table">, field?: string) {
    return !!field && !!(component.transforms?.some(item => item.target === field) ||
        component.columns?.some(column => column.field === field && column.displayPlan))
}
