import { workflowPageSupported, type ExportRequest } from "../../../../../shared/schemas/workflow.js"
import type { WorkspaceRuntimeParams } from "@shared/schemas/workspace"

// Only offer workflow actions when the server can reproduce the displayed page exactly.
export function workflowPageParams(params: WorkspaceRuntimeParams): ExportRequest["params"] {
    const { controls, orderBy, offset, table } = params
    const pageSize = table?.pageSize
    if (params.link || params.parent || params.chart || params.rowKey !== undefined || params.search || !workflowPageSupported(table)) return
    return { controls, orderBy, offset, table: pageSize === undefined ? undefined : { pageSize } }
}
