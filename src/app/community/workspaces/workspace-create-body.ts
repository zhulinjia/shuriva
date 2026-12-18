import type { WorkspaceDocument } from "@shared/schemas/workspace"

// A superseded API binding cannot be validated as a historical starting point.
// Use the explicitly reviewed document as the first revision in that case.
export function workspaceCreateBody(initial: WorkspaceDocument | undefined, document: WorkspaceDocument, bindingRejected = false) {
    if (!initial || initial === document) return document
    const obsoleteRead = initial.queries.some(old => {
        if (!old.api) return false
        const next = document.queries.find(q => q.id === old.id && q.datasourceId === old.datasourceId && q.table === old.table)
        return next?.api ? old.api.revision !== next.api.revision : bindingRejected
    })
    const obsoleteAction = initial.apiActions?.some(old => {
        const next = document.apiActions?.find(action =>
            action.datasourceId === old.datasourceId && action.operationId === old.operationId)
        return next ? old.revision !== next.revision : bindingRejected
    })
    return obsoleteRead || obsoleteAction ? document : { document, initialDocument: initial }
}
