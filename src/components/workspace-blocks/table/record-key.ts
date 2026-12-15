import { isSelectableRowKey } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"

export function recordKey(row: WorkspaceQueryRow, field?: string) {
    if (!field || !Object.hasOwn(row, field)) return
    const key = row[field]
    if (isSelectableRowKey(key)) return key
}
