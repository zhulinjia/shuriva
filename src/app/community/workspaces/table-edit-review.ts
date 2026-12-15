import type { ComputedColumn } from "@shared/schemas/workspace-blocks/computed"
import type { WorkspaceDocument } from "@shared/schemas/workspace"

// An AI proposal may reuse an identifier from a private status column it could not see.
export function lostCalculations(previous: ComputedColumn[], current: ComputedColumn[]) {
    const kept = new Map(current.map((column) => [column.field, column]))
    return previous.filter((column) => {
        const replacement = kept.get(column.field)
        return !replacement || (column.operation === "status" && JSON.stringify(column) !== JSON.stringify(replacement))
    })
}

export function losesTableSettings(before: WorkspaceDocument, after: WorkspaceDocument) {
    return before.components.some((item) => {
        if ("computed" in item && item.computed?.length) {
            const next = after.components.find((component) => component.id === item.id)
            if (lostCalculations(item.computed, next && "computed" in next ? next.computed ?? [] : []).length) return true
        }
        if ("views" in item && item.views?.length) {
            const next = after.components.find((component) => component.id === item.id)
            if (!next || !("views" in next) || !next.views || next.views.length < item.views.length) return true
        }
        return false
    })
}
