import type { WorkspaceDocument, WorkspaceQuery, WorkspaceRuntimeParams } from "@/shared/workspace-schema"
import type { DatasourcePreferences, DatasourceSchema } from "@/shared/datasource-metadata"

export type LiveSource = { id: string; name: string; engine: "sqlite" | "postgresql" | "mysql" }
export type LiveWorkspace = { id: string; revision: number; updatedAt: string; document: WorkspaceDocument }
export type LiveRow = Record<string, unknown>

export class ApiError extends Error {
    status: number
    code?: string
    constructor(status: number, message: string, code?: string) {
        super(message)
        this.name = "ApiError"
        this.status = status
        this.code = code
    }
}

export async function api<T>(path: string, options: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
    const response = await fetch(`/api${path}`, {
        method: options.method ?? "GET",
        credentials: "same-origin",
        signal: options.signal,
        headers: { "x-shuriva-request": "1", ...(options.body === undefined ? {} : { "content-type": "application/json" }) },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }).catch((error: unknown) => {
        if (options.signal?.aborted) throw error
        throw new ApiError(0, "无法连接 Shuriva 服务，请检查网络后重试。", "network_error")
    })
    const result: unknown = await response.json().catch((error: unknown) => {
        if (options.signal?.aborted) throw error
        return null
    })
    if (!response.ok) {
        const message =
            typeof result === "object" && result && "error" in result && typeof result.error === "string" ? result.error : "请求失败"
        const code = typeof result === "object" && result && "code" in result && typeof result.code === "string" ? result.code : undefined
        throw new ApiError(response.status, message, code)
    }
    return result as T
}

export function apiErrorMessage(error: unknown, fallback: string): string {
    return error instanceof ApiError ? error.message : fallback
}

export const getSources = () => api<LiveSource[]>("/datasources")
export const getDatasourceSchema = (id: string) => api<DatasourceSchema>(`/datasources/${encodeURIComponent(id)}/schema`)
export const saveDatasourceMetadata = (id: string, preferences: DatasourcePreferences) =>
    api<DatasourcePreferences>(`/datasources/${encodeURIComponent(id)}/metadata`, { method: "PUT", body: preferences })
export const getWorkspaces = () => api<LiveWorkspace[]>("/workspaces")

async function readWorkspaceRows(path: string, body: unknown, signal?: AbortSignal) {
    const result = await api<{ rows?: unknown } | null>(path, { method: "POST", body, signal })
    if (!Array.isArray(result?.rows) || result.rows.some((row) => !row || typeof row !== "object" || Array.isArray(row))) {
        throw new ApiError(502, "服务端返回了无法显示的查询结果。", "invalid_query_result")
    }
    return { rows: result.rows as LiveRow[] }
}

export const previewQuery = (query: WorkspaceQuery, signal?: AbortSignal) => readWorkspaceRows("/workspaces/preview", query, signal)

export function previewWorkspaceComponent(
    document: WorkspaceDocument,
    componentId: string,
    params: WorkspaceRuntimeParams,
    signal: AbortSignal,
) {
    return readWorkspaceRows("/workspaces/preview", { document, componentId, params }, signal)
}

export function queryWorkspaceComponent(
    { id, revision }: Pick<LiveWorkspace, "id" | "revision">,
    componentId: string,
    params: WorkspaceRuntimeParams,
    signal: AbortSignal,
) {
    return readWorkspaceRows(`/workspaces/${encodeURIComponent(id)}/query`, { revision, componentId, params }, signal)
}
