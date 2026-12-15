import type {
    CreateWorkspaceRequest, PreviewWorkspaceRequest, QueryWorkspaceRequest,
    UpdateWorkspaceRequest, VersionPreviewRequest, VersionQueryRequest, WorkspaceHistoryRequest,
} from "@shared/schemas/workspace-requests"
import type { WorkspaceDocument, WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import { versionPreviewSchema, workspaceVersionsSchema } from "@shared/schemas/workspace-versions"
import { workspaceSummaryListSchema } from "@shared/schemas/workspace-summary"
import { workspaceQueryPageSchema, workspaceQueryResultSchema } from "@shared/schemas/workspace-results"
import { workspaceResponseSchema, type StoredWorkspace } from "@shared/schemas/workspace-response"
import { api, ApiError } from "./http"

const workspaceResponse = { schema: workspaceResponseSchema, message: "服务端返回了无法读取的工作台文档。" }
const summaryListResponse = { schema: workspaceSummaryListSchema, message: "无法读取工作台目录。" }

export const getWorkspaces = () => api("/workspaces?view=summary", { response: summaryListResponse })
export const getWorkspace = (id: string) => api(`/workspaces/${encodeURIComponent(id)}`, { response: workspaceResponse })
export const getWorkspaceVersions = (id: string, signal: AbortSignal) =>
    api(`/workspaces/${encodeURIComponent(id)}/versions`, {
        signal, response: { schema: workspaceVersionsSchema, message: "无法读取版本历史，请刷新后重试。" },
    })
export type VersionPreviewTarget = { id: string } & VersionPreviewRequest

export function getVersionPreview({ id, revision, targetRevision }: VersionPreviewTarget, signal: AbortSignal) {
    return api(`/workspaces/${encodeURIComponent(id)}/versions/preview`, {
        method: "POST", body: { revision, targetRevision }, signal,
        response: { schema: versionPreviewSchema, message: "无法读取此版本的工作台布局。" },
    })
}

export const createWorkspace = (body: CreateWorkspaceRequest, key: string) =>
    api("/workspaces", { method: "POST", body, headers: { "Idempotency-Key": key }, response: workspaceResponse })

export const restoreWorkspace = (id: string, body: WorkspaceHistoryRequest) =>
    api(`/workspaces/${encodeURIComponent(id)}`, { method: "PUT", body, response: workspaceResponse })

export const updateWorkspace = ({ id, revision }: Pick<StoredWorkspace, "id" | "revision">, document: WorkspaceDocument) =>
    api(`/workspaces/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: { revision, document } satisfies UpdateWorkspaceRequest,
        response: workspaceResponse,
    })

async function readWorkspaceRows(
    path: string, body: QueryWorkspaceRequest | PreviewWorkspaceRequest | VersionQueryRequest, signal?: AbortSignal, pageInfo = false,
) {
    const result = await api(path, { method: "POST", body, signal, headers: pageInfo ? { "x-shuriva-page-info": "1" } : undefined })
    const schema = pageInfo ? workspaceQueryPageSchema : workspaceQueryResultSchema
    const parsed = schema.safeParse(result)
    if (!parsed.success) {
        const invalidPage = parsed.error.issues[0]?.path[0] === "hasMore"
        throw new ApiError(502, invalidPage ? "服务端返回了无效的分页结果。" : "服务端返回了无法显示的查询结果。", "invalid_query_result")
    }
    return parsed.data
}

export function previewWorkspaceComponent(
    document: WorkspaceDocument,
    componentId: string,
    params: WorkspaceRuntimeParams,
    signal: AbortSignal,
    pageInfo = false,
    baseline?: Pick<StoredWorkspace, "id" | "revision">,
) {
    return readWorkspaceRows("/workspaces/preview", { document, componentId, params, baseline } satisfies PreviewWorkspaceRequest, signal, pageInfo)
}

export function queryWorkspaceComponent(
    { id, revision }: Pick<StoredWorkspace, "id" | "revision">,
    componentId: string,
    params: WorkspaceRuntimeParams,
    signal: AbortSignal,
    pageInfo = false,
) {
    return readWorkspaceRows(`/workspaces/${encodeURIComponent(id)}/query`, { revision, componentId, params } satisfies QueryWorkspaceRequest, signal, pageInfo)
}

export function queryVersionComponent(
    { id, revision, targetRevision }: VersionPreviewTarget,
    componentId: string,
    params: WorkspaceRuntimeParams,
    signal: AbortSignal,
    pageInfo = false,
) {
    return readWorkspaceRows(`/workspaces/${encodeURIComponent(id)}/versions/query`, {
        revision, targetRevision, componentId, params,
    } satisfies VersionQueryRequest, signal, pageInfo)
}
