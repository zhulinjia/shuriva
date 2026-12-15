import type { WorkspaceDocument, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import type { QueryRow } from "../datasources/contracts.js"
import { executeWorkspaceComponent, type ComponentOrigin, type ComponentReadOptions, type WorkspaceSources } from "./runtime.js"

export function pageResult(rows: QueryRow[], limit?: number) {
    if (limit === undefined) return { rows }
    return { rows: rows.slice(0, limit), hasMore: rows.length > limit }
}

export async function readComponentResult(
    sources: WorkspaceSources, document: WorkspaceDocument, componentId: string,
    params: WorkspaceRuntimeParams | undefined, options: ComponentReadOptions,
    origin: ComponentOrigin,
) {
    const component = document.components.find((item) => item.id === componentId)
    let limit: number | undefined
    if (options.pageInfo && component?.type === "table") {
        limit = params?.table?.pageSize ?? document.queries.find((query) => query.id === component.queryId)?.limit
    } else if (options.pageInfo && component?.type === "chart") {
        limit = document.queries.find((query) => query.id === component.queryId)?.limit
    }
    const execution = { ...options, pageInfo: limit !== undefined }
    const rows = await executeWorkspaceComponent(sources, document, componentId, params, execution, origin)
    return pageResult(rows, limit)
}
