import { tableExportOptionsSchema, tableExportRequestSchema, type TableExportRequest } from "@shared/schemas/table-export"
import { queryWorkspaceSchema } from "@shared/schemas/workspace-requests"
import { api, apiBlob, ApiError } from "./http"

export type ExportQuery = Pick<TableExportRequest, "revision" | "componentId" | "params">
const path = (workspaceId: string) => `/workspaces/${encodeURIComponent(workspaceId)}/export`

export const tableExportOptions = (workspaceId: string, query: ExportQuery, signal: AbortSignal) =>
    api(path(workspaceId) + "-options", {
        method: "POST", body: queryWorkspaceSchema.parse(query), signal,
        response: { schema: tableExportOptionsSchema, message: "无法读取可导出字段，请重新打开导出窗口。" },
    })

export async function downloadTable(workspaceId: string, request: TableExportRequest, signal: AbortSignal) {
    const body = tableExportRequestSchema.safeParse(request)
    if (!body.success) throw new ApiError(400, "导出内容不完整，请重新核对当前页和字段。")
    const file = await apiBlob(path(workspaceId), body.data, signal)
    const expected = request.format === "csv" ? "text/csv" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    if (!file.size || file.type.split(";")[0] !== expected) throw new ApiError(502, "下载的文件为空或格式不符，请重新导出。")
    return file
}
