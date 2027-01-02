import { createElement, useContext, useEffect, useState, useSyncExternalStore } from "react"
import { containingSubview } from "@shared/workspace-subviews"
import { observeServerCalendar, serverCalendar } from "@/services/api/server-calendar"
import { followsCalendar } from "./workspace-filter-state"
import { readFailure } from "./read-guidance"
import { chartFrame } from "@/components/workspace-blocks/chart/derived"
import { TransformControl, type TransformControlProps } from "./transforms/control"
import { TransformHost } from "./transforms/host"
import { targetFields } from "./transforms/trial"
import { useRuntimeGeneration, useTransformDisplay } from "./transforms/use-display"
import { useBlockStatus } from "@/components/workspace-blocks/shared/block-status"
import type { BlockResult } from "@/components/workspace-blocks/shared/types"
import { clearWorkspaceSelections, rejectWorkspaceResults, resetWorkspaceResults, workspaceListQuery, workspaceResultsKey } from "../../queries"
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { ApiError } from "@/services/api/http"
import { reportRuntime } from "@/services/api/log-center"
import { browserSession } from "@/services/api/session-lifecycle"
import { readQueryDetails, readWorkspaceRows, type VersionPreviewTarget } from "@/services/api/workspaces"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import { type WorkspaceDocument, type WorkspaceRuntimeParams } from "@shared/schemas/workspace"

type SavedVersion = Pick<StoredWorkspace, "id" | "revision">
export type VersionReadScope = { kind: "version"; version: VersionPreviewTarget; instance: string
    filterCounts: readonly { id: string; count: number }[]
}
export type WorkspaceQueryScope =
    | VersionReadScope
    | { kind: "saved"; version: SavedVersion }
    | { kind: "draft"; instance: string; draftId?: string; binding: string; baseline?: SavedVersion }
export type QueryContext = {
    datasourceId: string
    sourceName?: string
    scope: WorkspaceQueryScope
    filters?: WorkspaceRuntimeParams["controls"]
    document: WorkspaceDocument
}

export function invalidatesSource(error: ApiError) {
    return error.status === 403 || error.code === "workspace_field_unavailable" || error.code === "workspace_source_unavailable" ||
        error.code === "workspace_source_changed" || error.code === "file_source_changed"
}

export function scopeRejected(error: unknown): error is ApiError {
    return error instanceof ApiError && ([401, 404, 409].includes(error.status) || invalidatesSource(error))
}

function localBindingFailure(error: unknown) {
    return error instanceof ApiError && ["file_relation_unavailable", "workspace_relation_unavailable",
        "workspace_invalid_rows_binding", "workspace_action_unavailable",
        "workspace_transform_denied"].includes(error.code ?? "")
}

export function inspectionReader(client: QueryClient, context: QueryContext, componentId: string,
    params: WorkspaceRuntimeParams, mode: "rows" | "page" | "total", anchor?: number) {
    const generation = browserSession.generation
    const inspectionParams = params.chart && anchor !== undefined ? { ...params, chart: { ...params.chart, anchor } } : params
    return async (signal: AbortSignal) => {
        try { return await readQueryDetails(context, componentId, inspectionParams, mode, signal) }
        catch (error) {
            // Another device may revoke access without sending a local source notification.
            if (!signal.aborted && generation === browserSession.generation && scopeRejected(error) && !localBindingFailure(error)) {
                resetWorkspaceResults(client, context.datasourceId, invalidatesSource(error) ? "source" : "results")
            }
            throw error
        }
    }
}

export function useScopeFailure(datasourceId: string, error: unknown) {
    const client = useQueryClient()
    const denied = scopeRejected(error)
    // A local relation or action error invalidates this result. Keep its error visible so the user can rebind it.
    const local = localBindingFailure(error)
    useEffect(() => {
        if (!denied || local) return
        if (invalidatesSource(error)) {
            rejectWorkspaceResults(client, datasourceId)
        } else clearWorkspaceSelections(client, datasourceId)
    }, [client, datasourceId, denied, error, local])
    if (denied || local) return getQueryFailure(error)
}

const idle = () => () => {}
const noClock = () => undefined

function useComponentRows(
    context: QueryContext, componentId: string, input: WorkspaceRuntimeParams,
    enabled: boolean, pageInfo: boolean, client: QueryClient,
) {
    const { datasourceId, scope } = context
    const component = context.document.components.find((item) => item.id === componentId)
    const params = context.filters && component?.type !== "table"
        ? { ...input, controls: { ...input.controls, ...context.filters } } : input
    const scripted = Boolean(component && "transforms" in component && component.transforms?.length)
    const epoch = useRuntimeGeneration(scripted)
    const active = enabled && (!scripted || epoch.startsWith("active"))
    const relative = active && component && followsCalendar(context.document, component, params)
    const observe = relative || active && component?.type === "chart" && !!params.chart
    const clock = useSyncExternalStore(observe ? observeServerCalendar : idle, observe ? serverCalendar : noClock)
    const dayRevision = relative ? clock?.revision : undefined
    const result = useQuery({
        queryKey: [...workspaceResultsKey(datasourceId), browserSession.generation, scope, componentId,
            dayRevision ? { params, dayRevision } : params, pageInfo, ...(scripted ? [epoch] : [])],
        // A child result belongs only to the current selection. Drop the cached page when its observer leaves.
        gcTime: scripted || params.link || component && "subview" in component && component.subview || params.parent || params.rowKey !== undefined || scope.kind === "version" ? 0 : undefined,
        queryFn: async ({ signal }) => {
            try {
                const page = await readWorkspaceRows(context, componentId, params, signal, pageInfo, scripted)
                return { ...page, frame: scripted && component?.type === "chart" ? chartFrame(params, page) : undefined }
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
    useScopeFailure(datasourceId, result.error)
    const query = component && component.type !== "placeholder" ? context.document.queries.find(q => q.id === component.queryId) : undefined
    return { params, scripted, epoch, active, result, query, dayRevision, today: clock?.today }
}

// Both the toolbar and column shortcuts open the same editor for the current read.
export function useTransformControl(props: TransformControlProps) {
    const { context, componentId, display } = props
    const host = useContext(TransformHost)
    const [field, setField] = useState<string>()
    const component = context.document.components.find(item => item.id === componentId)
    const fields = component?.type === "table" && context.scope.kind !== "version" && host &&
        (host.enabled || display) && !containingSubview(context.document, component) ? targetFields({ context, component }) : []
    const selected = field && fields.includes(field) ? field : undefined
    if (field && !selected) setField(undefined)
    return {
        columnScripts: host && fields.length && (!host.locked || display)
            ? { componentId, fields, enabled: host.enabled, open: setField } : undefined,
        transformControl: createElement(TransformControl, { ...props, field: selected, clearField: () => setField(undefined) }),
    }
}

export function useWorkspaceComponent(
    context: QueryContext,
    componentId: string,
    input: WorkspaceRuntimeParams,
    { enabled = true, pageInfo = false }: { enabled?: boolean; pageInfo?: boolean } = {},
): BlockResult {
    const { datasourceId, scope } = context
    const client = useQueryClient()
    const { params, scripted, epoch, active, result, query, dayRevision, today } =
        useComponentRows(context, componentId, input, enabled, pageInfo, client)
    const fresh = active && result.isSuccess && result.fetchStatus === "idle"
    const display = useTransformDisplay(context, componentId, epoch, fresh ? result.data.rows : undefined,
        fresh ? result.data.transformRead : undefined, fresh ? result.data.frame : undefined)
    const control = useTransformControl({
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
    const calendar = scope.kind !== "version" && result.data && "calendar" in result.data ? result.data.calendar : undefined
    return {
        status,
        inspection: enabled && scope.kind !== "version" ? {
            query, sourceName: context.sourceName,
            read: inspectionReader(client, context, componentId, params, pageInfo ? "page" : "rows", calendar?.anchor),
        } : undefined,
        transforms: display?.fields,
        transformScope: scripted ? epoch : undefined,
        ...control,
        rows: status === "ready" ? result.data?.rows ?? [] : [],
        dayRevision, today, calendar,
        grain: result.data && "grain" in result.data ? result.data.grain : undefined,
        defaultHidden: result.data?.defaultHidden,
        defaultSorts: result.data && "defaultSorts" in result.data ? result.data.defaultSorts : undefined,
        filterOptions: result.data && "filterOptions" in result.data ? result.data.filterOptions : undefined,
        disabledFields: result.data?.disabledFields,
        history: scope.kind === "version",
        hasMore: result.data?.hasMore === true,
        pending: result.isPending || result.isFetching || display?.pending === true,
        refreshing: result.isFetching,
        updatedAt: result.dataUpdatedAt,
        autoRefreshKey: enabled && scope.kind === "saved"
            ? JSON.stringify([scope.version.id, datasourceId, componentId]) : undefined,
        refresh: trigger => {
            const generation = browserSession.generation
            void result.refetch().then(next => {
                if (trigger === "automatic" && scope.kind === "saved" && next.isError && next.error !== result.error &&
                    generation === browserSession.generation) {
                    reportRuntime(scope.version, "auto_refresh_failure", componentId, next.error instanceof ApiError ? next.error.logRequestId : undefined)
                }
            })
        },
        failure: result.isError ? getQueryFailure(result.error) : undefined,
    }
}

export function getQueryFailure(error: unknown) {
    return readFailure(error instanceof ApiError ? error : undefined)
}
