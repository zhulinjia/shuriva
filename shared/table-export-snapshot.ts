import type { WorkspaceQueryRow } from "./schemas/workspace-results.js"

// Use raw fields in query order. Column labels, display formatting and browser property order do not identify a page.
export function exportPageBytes(fields: readonly string[], rows: readonly WorkspaceQueryRow[]) {
    const values = rows.map((row) => fields.map((field) => {
        if (!Object.hasOwn(row, field) || row[field] === undefined) throw new Error("Incomplete export page")
        return row[field]
    }))
    return new TextEncoder().encode(JSON.stringify([fields, values]))
}
