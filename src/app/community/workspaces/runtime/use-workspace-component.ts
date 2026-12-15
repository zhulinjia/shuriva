import { createElement } from "react"
import { TransformControl } from "./transforms/control"
import { useRuntimeGeneration, useTransformDisplay } from "./transforms/use-display"
import { useBlockStatus } from "@/components/workspace-blocks/shared/block-status"
import type { BlockResult } from "@/components/workspace-blocks/shared/types"
import { workspaceListQuery, workspaceResultsKey } from "../../queries"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ApiError } from "@/services/api/http"
import { browserSession } from "@/services/api/session-lifecycle"
import { readWorkspaceRows, type VersionPreviewTarget } from "@/services/api/workspaces"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { VersionDisplayColumn } from "@shared/schemas/workspace-versions"
import type { WorkspaceDocument, WorkspaceRuntimeParams } from "@shared/schemas/workspace"

type SavedVersion = Pick<StoredWorkspace, "id" | "revision">
export type VersionReadScope = { kind: "version"; version: VersionPreviewTarget; instance: string
    filterCounts?: readonly { id: string; count: number }[]
    displayColumns?: readonly VersionDisplayColumn[]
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
    context: QueryContext,
    componentId: string,
    params: WorkspaceRuntimeParams,
    { enabled = true, pageInfo = false } = {},
): BlockResult {
    const { datasourceId, scope } = context
    const client = useQueryClient()
    const component = context.document.components.find((item) => item.id === componentId)
    const scripted = Boolean(component && "transforms" in component && component.transforms?.length)
    const epoch = useRuntimeGeneration(scripted)
    const active = enabled && (!scripted || epoch.startsWith("active"))
    const result = useQuery({
        queryKey: [...workspaceResultsKey(datasourceId), browserSession.generation, scope, componentId, params, pageInfo, ...(scripted ? [epoch] : [])],
        // A child result belongs only to the current selection. Drop the cached page when its observer leaves.
        gcTime: scripted || params.parent || scope.kind === "version" ? 0 : undefined,
        queryFn: async ({ signal }) => {
            try {
                return await readWorkspaceRows(context, componentId, params, signal, pageInfo, scripted)
            } catch (error) {
                if (error instanceof ApiError && error.code === "workspace_revision_conflict") {
                    void client.invalidateQueries({ queryKey: workspaceListQuery.queryKey })
                }
                throw error
            }
        },
        retry: false,
        enabled: active,
        staleTime: 0,
    })
    const fresh = active && result.isSuccess && result.fetchStatus === "idle"
    const display = useTransformDisplay(context, componentId, epoch, fresh ? result.data.rows : undefined,
        fresh ? result.data.transformRead : undefined)
    const transformControl = createElement(TransformControl, {
        context, componentId, params, ready: fresh, display, updatedAt: result.dataUpdatedAt,
        refresh: async () => {
            const response = await result.refetch()
            return response.isSuccess ? response.data.transformRead : undefined
        },
    })
    useBlockStatus(scope.kind !== "version" || !enabled ? undefined
        : result.error instanceof ApiError && result.error.code === "workspace_revision_conflict" ? "stale"
        : result.isError ? "failed"
        : result.isPending || result.fetchStatus !== "idle" || display?.pending ? "loading"
        : display && !display.verified ? "failed" : "ready")
    const status = (!active && scripted) || result.fetchStatus === "paused" ? "paused"
        : result.isPending || (result.isFetching && !result.isFetchedAfterMount) ? "loading"
        : result.isError ? "error" : "ready"
    return {
        status,
        transforms: display?.fields,
        transformScope: scripted ? epoch : undefined,
        transformControl,
        rows: result.data?.rows ?? [],
        versionDisplay: scope.kind === "version" ? result.data?.versionDisplay ?? [] : undefined,
        hasMore: result.data?.hasMore === true,
        pending: result.isPending || result.isFetching || display?.pending === true,
        refreshing: result.isFetching,
        updatedAt: result.dataUpdatedAt,
        refresh: () => { void result.refetch() },
        failure: result.isError ? getQueryFailure(result.error) : undefined,
    }
}

export function getQueryFailure(error: unknown) {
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
            return { message: error.message, retryable: true, transient: true }
        case 502:
        case 503:
        case 504:
            return { ...failed, transient: !error.code || error.code === "query_interrupted" }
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
