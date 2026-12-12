import type { WorkspaceDocument, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import type { QueryExecutionOptions, QueryRow } from "../datasources/contracts.js"
import { executeWorkspaceComponent, type WorkspaceSources } from "./runtime.js"

export function pageResult(rows: QueryRow[], limit?: number) {
    if (limit === undefined) return { rows }
    return { rows: rows.slice(0, limit), hasMore: rows.length > limit }
}

export async function readComponentResult(
    sources: WorkspaceSources, document: WorkspaceDocument, componentId: string,
    params: WorkspaceRuntimeParams | undefined, options: QueryExecutionOptions,
) {
    const component = document.components.find((item) => item.id === componentId)
    const limit = options.pageInfo && component?.type === "table"
        ? document.queries.find((query) => query.id === component.queryId)?.limit
        : undefined
    const rows = await executeWorkspaceComponent(sources, document, componentId, params, { ...options, pageInfo: limit !== undefined })
    return pageResult(rows, limit)
}
