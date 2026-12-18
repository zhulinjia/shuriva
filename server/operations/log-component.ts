import { createHash } from "node:crypto"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { LogPage } from "../../shared/schemas/log-center.js"

// IDs may be user-supplied. Persist only a reference and look up display names on authorized reads.
export function componentRef(id: string) {
    return createHash("sha256").update(id).digest("hex").slice(0, 24)
}

export function componentLabels(items: LogPage["items"], document: () => WorkspaceDocument) {
    const needed = new Set(items.flatMap(row => row.kind !== "ai" && row.componentRef ? [row.componentRef] : []))
    const labels: Record<string, string> = {}
    if (!needed.size) return labels
    try {
        for (const component of document().components) {
            const ref = componentRef(component.id)
            if (needed.has(ref) && component.title) labels[ref] = component.title
        }
    } catch { /* Removed, recycled and unavailable documents retain only opaque references. */ }
    return labels
}
