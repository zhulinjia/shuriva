import { isPlainRowsQuery, type WorkspaceDocument } from "./schemas/workspace.js"
import { blockOwner } from "./workspace-subviews.js"

/** Structural eligibility only. The server still checks the current source, key and export permissions. */
export function canTransferFrom(document: WorkspaceDocument, componentId: string): boolean {
    const component = document.components.find(item => item.id === componentId)
    if (!component || component.type !== "table" && component.type !== "detail" ||
        blockOwner(component) || component.transforms?.length || component.type === "table" && component.form?.standalone) return false
    if (document.components.some(other => blockOwner(other) === component.id)) return false
    const query = document.queries.find(q => q.id === component.queryId)
    return !!query && (query.api !== undefined || isPlainRowsQuery(query))
}
