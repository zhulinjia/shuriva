import { draftLogHeaders } from "./draft-log"
import { TRANSFORM_READ_HEADER } from "@shared/schemas/transform-access"
import type {
    CreateWorkspaceRequest, PreviewWorkspaceRequest, QueryWorkspaceRequest,
    UpdateWorkspaceRequest, VersionPreviewRequest, VersionQueryRequest, WorkspaceHistoryRequest,
} from "@shared/schemas/workspace-requests"
import { deleteWorkspaceSchema } from "@shared/schemas/workspace-requests"
import type { WorkspaceDocument, WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import {
    matchesVersionRead, VERSION_READ_HEADER, versionPreviewSchema,
    versionQueryPageSchema, versionQueryResultSchema, workspaceVersionsSchema, type VersionDisplayColumn,
} from "@shared/schemas/workspace-versions"
import { createClientId } from "@/lib/client-id"
import { workspaceSummaryListSchema, workspaceManagedSchema, workspaceManageSchema, type WorkspaceManage } from "@shared/schemas/workspace-summary"
import { duplicateWorkspaceSchema, type DuplicateWorkspace } from "@shared/schemas/workspace-duplicate"
import { queryDetailsSchema, workspaceQueryPageSchema, workspaceQueryResultSchema, workspaceQueryTotalSchema } from "@shared/schemas/workspace-results"
import { memoryChangeSchema, workspaceMemorySchema, type MemoryChange } from "@shared/schemas/workspace-memory"
import { workspaceResponseSchema, type StoredWorkspace } from "@shared/schemas/workspace-response"
import { api, ApiError } from "./http"
import { comparableDisplayDocument, displayChanges } from "@shared/display-plan/document"

const workspaceResponse = { schema: workspaceResponseSchema, message: "服务端返回了无法读取的工作台文档。" }
const summaryListResponse = { schema: workspaceSummaryListSchema, message: "无法读取工作台目录。" }

export function workspaceMemory(id: string, change?: MemoryChange) {
    return api(`/workspaces/${encodeURIComponent(id)}/assistant-memory`, {
        ...(change && { method: "POST", body: memoryChangeSchema.parse(change) }),
        response: { schema: workspaceMemorySchema, message: "无法读取制作进度和业务规则。" },
    })
}

export const getWorkspaces = () => api("/workspaces", { response: summaryListResponse })
export const getTrashedWorkspaces = () => api("/workspaces/trash", { response: summaryListResponse })
const managementResponse = { schema: workspaceManagedSchema, message: "无法确认工作台更新结果，请刷新列表核对。" }
export const manageWorkspace = (id: string, body: WorkspaceManage) =>
    api(`/workspaces/${encodeURIComponent(id)}/manage`, { method: "POST", body: workspaceManageSchema.parse(body), response: managementResponse })
export const deleteWorkspace = (id: string, revision: number) =>
    api(`/workspaces/${encodeURIComponent(id)}`, { method: "DELETE", body: deleteWorkspaceSchema.parse({ revision }), response: managementResponse })
export const duplicateWorkspace = (id: string, body: DuplicateWorkspace, key: string) =>
    api(`/workspaces/${encodeURIComponent(id)}/duplicate`, {
        method: "POST", body: duplicateWorkspaceSchema.parse(body), headers: { "Idempotency-Key": key }, response: workspaceResponse,
    })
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

export const createWorkspace = (body: CreateWorkspaceRequest, key: string, draft?: string) =>
    api("/workspaces", { method: "POST", body, headers: { "Idempotency-Key": key, ...draftLogHeaders(draft) }, response: workspaceResponse })

export const restoreWorkspace = (id: string, body: WorkspaceHistoryRequest) =>
    api(`/workspaces/${encodeURIComponent(id)}`, { method: "PUT", body, response: workspaceResponse })

export async function updateWorkspace(saved: Pick<StoredWorkspace, "id" | "revision" | "document">, document: WorkspaceDocument, taskReceipt?: string) {
    const { id, revision } = saved
    const changes = displayChanges(saved.document, document)
    const expected = comparableDisplayDocument(document)
    const confirms = (result: StoredWorkspace) => result.id === id &&
        (result.revision === revision + 1 ||
            (result.revision === revision && comparableDisplayDocument(saved.document) === expected)) &&
        comparableDisplayDocument(result.document) === expected
    const unknown = () => new ApiError(0, "暂时无法确认是否保存成功。草稿已保留，请恢复连接后核对工作台版本。", "workspace_save_unknown")
    try {
        const result = await api(`/workspaces/${encodeURIComponent(id)}`, {
            method: "PUT",
            body: { revision, document, displayChanges: changes, taskReceipt } satisfies UpdateWorkspaceRequest,
            response: workspaceResponse,
        })
        if (!confirms(result)) throw unknown()
        return result
    } catch (error) {
        if (!(error instanceof ApiError) || (error.status !== 0 && error.status < 500)) throw error
        const latest = await getWorkspace(id).catch(() => undefined)
        if (!latest || latest.id !== id) throw unknown()
        if (confirms(latest)) return latest
        if (latest.revision !== revision) throw new ApiError(409, "工作台已更新，请核对版本后重试。", "workspace_revision_conflict")
        throw error
    }
}

type SavedVersion = Pick<StoredWorkspace, "id" | "revision">
type ComponentTarget = {
    document: WorkspaceDocument
    scope: { kind: "saved"; version: SavedVersion } | { kind: "draft"; baseline?: SavedVersion; draftId?: string }
        | { kind: "version"; version: VersionPreviewTarget; displayColumns: readonly VersionDisplayColumn[] }
}

function componentRequest({ document, scope }: ComponentTarget, componentId: string, params: WorkspaceRuntimeParams) {
    if (scope.kind === "draft") {
        const body = { document, componentId, params, baseline: scope.baseline } satisfies PreviewWorkspaceRequest
        return { path: "/workspaces/preview", body }
    }
    const { id, revision } = scope.version
    const path = `/workspaces/${encodeURIComponent(id)}`
    if (scope.kind === "version") {
        const body = { revision, targetRevision: scope.version.targetRevision, componentId, params } satisfies VersionQueryRequest
        return { path: path + "/versions/query", body }
    }
    return { path: path + "/query", body: { revision, componentId, params } satisfies QueryWorkspaceRequest }
}

export async function readQueryDetails(
    target: ComponentTarget, componentId: string, params: WorkspaceRuntimeParams,
    mode: "page" | "rows" | "total", signal: AbortSignal,
) {
    const { scope, document } = target
    if (scope.kind === "version") throw new ApiError(400, "历史预览不提供查询详情。")
    const body = scope.kind === "draft"
        ? { kind: scope.kind, document, componentId, params, mode, baseline: scope.baseline }
        : { kind: scope.kind, id: scope.version.id, revision: scope.version.revision, componentId, params, mode }
    return api("/workspaces/query-details", {
        method: "POST", body, signal, response: { schema: queryDetailsSchema, message: "无法读取查询详情。" },
    })
}

export async function readWorkspaceRows(
    target: ComponentTarget, componentId: string, params: WorkspaceRuntimeParams, signal?: AbortSignal, pageInfo = false, transformRead = false,
) {
    const { path, body } = componentRequest(target, componentId, params)
    const headers: Record<string, string> = pageInfo ? { "x-shuriva-page-info": "1" } : {}
    if (target.scope.kind === "draft" && !target.scope.baseline) Object.assign(headers, draftLogHeaders(target.scope.draftId))
    if (transformRead) headers[TRANSFORM_READ_HEADER] = "1"
    if (target.scope.kind === "version") {
        const { version, displayColumns } = target.scope
        const readId = createClientId()
        const result = await api(path, {
            method: "POST", body, signal, headers: { ...headers, [VERSION_READ_HEADER]: readId },
        })
        const parsed = (pageInfo ? versionQueryPageSchema : versionQueryResultSchema).safeParse(result)
        if (!parsed.success || !matchesVersionRead(parsed.data.versionDisplay,
            { ...version, componentId, readId }, displayColumns)) {
            throw new ApiError(502, "历史显示标记不完整或已过期，此模块不可预览。", "invalid_query_result")
        }
        const { rows, versionDisplay } = parsed.data
        return { rows, grain: parsed.data.grain, defaultHidden: parsed.data.defaultHidden, disabledFields: parsed.data.disabledFields,
            transformRead: parsed.data.transformRead, hasMore: "hasMore" in parsed.data && parsed.data.hasMore === true, versionDisplay: versionDisplay.columns }
    }
    const result = await api(path, { method: "POST", body, signal, headers })
    const schema = pageInfo ? workspaceQueryPageSchema : workspaceQueryResultSchema
    const parsed = schema.safeParse(result)
    if (!parsed.success) {
        const invalidPage = parsed.error.issues[0]?.path[0] === "hasMore"
        throw new ApiError(502, invalidPage ? "服务端返回了无效的分页结果。" : "服务端返回了无法显示的查询结果。", "invalid_query_result")
    }
    return { ...parsed.data, versionDisplay: undefined }
}

export async function readWorkspaceTotal(
    target: ComponentTarget, componentId: string, params: WorkspaceRuntimeParams, signal: AbortSignal,
) {
    const { path, body } = componentRequest(target, componentId, params)
    const result = await api(path, {
        method: "POST", body, signal, headers: {
            "x-shuriva-page-info": "total",
            ...(target.scope.kind === "draft" && !target.scope.baseline && draftLogHeaders(target.scope.draftId)),
            ...(target.scope.kind === "version" && { [VERSION_READ_HEADER]: createClientId() }),
        },
        response: { schema: workspaceQueryTotalSchema, message: "服务端返回了无效的总条数。" },
    })
    return result.total
}
