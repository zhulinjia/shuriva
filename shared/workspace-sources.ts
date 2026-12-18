import type { WorkspaceDocument } from "./schemas/workspace.js"

export function workspaceSourceIds(document: WorkspaceDocument) {
    return [...new Set([...document.queries, ...document.apiActions ?? []]
        .map(item => item.datasourceId))]
}
