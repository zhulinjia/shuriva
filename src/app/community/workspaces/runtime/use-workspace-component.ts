import { useBlockStatus } from "@/components/workspace-blocks/shared/block-status"
import type { BlockResult } from "@/components/workspace-blocks/shared/types"
import { workspaceListQuery, workspaceResultsKey } from "../../queries"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ApiError } from "@/services/api/http"
import { browserSession } from "@/services/api/session-lifecycle"
import { previewWorkspaceComponent, queryVersionComponent, queryWorkspaceComponent, type VersionPreviewTarget } from "@/services/api/workspaces"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { WorkspaceDocument, WorkspaceRuntimeParams } from "@shared/schemas/workspace"

type SavedVersion = Pick<StoredWorkspace, "id" | "revision">
export type VersionReadScope = { kind: "version"; version: VersionPreviewTarget; instance: string
    filterCounts?: readonly { id: string; count: number }[]
}
export type WorkspaceQueryScope =
    | VersionReadScope
    | { kind: "saved"; version: SavedVersion }
    | { kind: "draft"; instance: string; binding: string; baseline?: SavedVersion }
export type QueryContext = {
    datasourceId: string
    scope: WorkspaceQueryScope
    document: WorkspaceDocument
}

export function useWorkspaceComponent(
    { datasourceId, document, scope }: QueryContext,
    componentId: string,
    params: WorkspaceRuntimeParams,
    { enabled = true, pageInfo = false } = {},
): BlockResult {
    const client = useQueryClient()
    const result = useQuery({
        queryKey: [...workspaceResultsKey(datasourceId), browserSession.generation, scope, componentId, params, pageInfo],
        // A child result belongs only to the current selection. Drop the cached page when its observer leaves.
        gcTime: params.parent || scope.kind === "version" ? 0 : undefined,
        queryFn: async ({ signal }) => {
            try {
                if (scope.kind === "version") return await queryVersionComponent(scope.version, componentId, params, signal, pageInfo)
                if (scope.kind === "draft") return await previewWorkspaceComponent(document, componentId, params, signal, pageInfo, scope.baseline)
                return await queryWorkspaceComponent(scope.version, componentId, params, signal, pageInfo)
            } catch (error) {
                if (error instanceof ApiError && error.code === "workspace_revision_conflict") {
                    void client.invalidateQueries({ queryKey: workspaceListQuery.queryKey })
                }
                throw error
            }
        },
        retry: false,
        enabled,
        staleTime: 0,
    })
    useBlockStatus(scope.kind !== "version" || !enabled ? undefined
        : result.error instanceof ApiError && result.error.code === "workspace_revision_conflict" ? "stale"
        : result.isError ? "failed"
        : result.isPending || result.fetchStatus !== "idle" ? "loading" : "ready")
    const status = result.fetchStatus === "paused" ? "paused"
        : result.isPending || (result.isFetching && !result.isFetchedAfterMount) ? "loading"
        : result.isError ? "error" : "ready"
    return {
        status,
        rows: result.data?.rows ?? [],
        hasMore: result.data?.hasMore === true,
        pending: result.isPending || result.isFetching,
        refreshing: result.isFetching,
        updatedAt: result.dataUpdatedAt,
        refresh: () => { void result.refetch() },
        failure: result.isError ? getQueryFailure(result.error) : undefined,
    }
}

function getQueryFailure(error: unknown) {
    const failed = { message: "此模块的数据读取失败，请检查数据源连接后重试。", retryable: true }
    if (!(error instanceof ApiError)) return failed
    if (error.code === "file_relation_unavailable" || error.code === "workspace_relation_unavailable"
        || error.code === "workspace_invalid_rows_binding" || error.code === "workspace_action_unavailable") {
        return { message: error.message, retryable: false }
    }
    if (error.code === "workspace_invalid_params") return { message: error.message, retryable: false }
    if (error.code === "file_source_changed") return { message: error.message, retryable: true }
    if (error.code === "invalid_query_result") return { message: error.message, retryable: true }
    if (error.code === "workspace_revision_conflict") return { message: "工作台版本已更新，请返回列表重新打开。", retryable: false }
    switch (error.status) {
        case 0:
            return { message: error.message, retryable: true }
        case 400:
            return { message: "当前查询配置或筛选值不可用，请检查条件后再试。", retryable: false }
        case 401:
            return { message: "登录已过期，请重新登录。", retryable: false }
        case 403:
            return { message: "没有权限读取此模块的数据。", retryable: false }
        case 404:
            return { message: "此模块绑定的数据源或工作台已不存在。", retryable: false }
        case 409:
            return { message: error.message, retryable: false }
        default:
            return failed
    }
}
