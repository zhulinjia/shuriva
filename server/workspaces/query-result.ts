import { WORKSPACE_QUERY_ROW_LIMIT, type WorkspaceDocument, type WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import type { QueryExecutionOptions, QueryRow } from "../datasources/contracts.js"
import { executeWorkspaceComponent, type ComponentOrigin, type WorkspaceSources } from "./runtime.js"

export function pageResult(rows: QueryRow[], limit?: number) {
    if (limit === undefined) return { rows }
    return { rows: rows.slice(0, limit), hasMore: rows.length > limit }
}

export async function readComponentResult(
    sources: WorkspaceSources, document: WorkspaceDocument, componentId: string,
    params: WorkspaceRuntimeParams | undefined, options: QueryExecutionOptions,
    origin: ComponentOrigin,
) {
    const component = document.components.find((item) => item.id === componentId)
    const summary = params?.table?.summary
    let limit: number | undefined
    if (summary) limit = summary.groupBy ? WORKSPACE_QUERY_ROW_LIMIT : 1
    else if (options.pageInfo && component?.type === "table") {
        limit = params?.table?.pageSize ?? document.queries.find((query) => query.id === component.queryId)?.limit
    }
    const execution = { ...options, pageInfo: limit !== undefined }
    const rows = await executeWorkspaceComponent(sources, document, componentId, params, execution, origin)
    return pageResult(rows, limit)
}
