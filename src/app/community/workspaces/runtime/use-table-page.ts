import { useEffect, useMemo } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import { useBlockStatus } from "@/components/workspace-blocks/shared/block-status"
import { ApiError } from "@/services/api/http"
import { browserSession } from "@/services/api/session-lifecycle"
import { readWorkspaceTotal } from "@/services/api/workspaces"
import { workspaceResultsKey } from "../../queries"
import { useDisplayedPage } from "./use-displayed-page"
import { inspectionReader, scopeRejected, useScopeFailure, useWorkspaceComponent, type QueryContext } from "./use-workspace-component"

// Page size and order change which rows are shown, never which rows match.
function matchingParams({ controls, parent, link, table }: WorkspaceRuntimeParams): WorkspaceRuntimeParams {
    const filters = table?.search || table?.where ? { search: table.search, where: table.where } : undefined
    return { controls, parent, link, table: filters }
}

function usePageTotal(
    context: QueryContext,
    componentId: string,
    params: WorkspaceRuntimeParams,
    read: ReturnType<typeof useWorkspaceComponent>,
    enabled: boolean,
    onPage: (offset: number) => void,
) {
    const client = useQueryClient()
    const { datasourceId, scope } = context
    const generation = browserSession.generation
    const day = read.dayRevision
    const { key, filters } = useMemo(() => {
        const filters = matchingParams(params)
        const key = [...workspaceResultsKey(datasourceId), generation, scope, componentId, "total", day ? { filters, day } : filters]
        return { key, filters }
    }, [datasourceId, generation, scope, componentId, params, day])
    const offset = params.offset ?? 0
    const ready = enabled && read.status === "ready" && !read.pending
    const end = offset + read.rows.length
    const emptyPage = ready && offset > 0 && !read.rows.length
    const known = ready && !emptyPage && !read.hasMore ? end : undefined
    const count = useQuery({
        queryKey: key,
        queryFn: ({ signal }) => readWorkspaceTotal(context, componentId, filters, signal),
        // Reauthorizing the page after a denied total must not re-enable that same failed count.
        enabled: query => ready && read.hasMore && !scopeRejected(query.state.error),
        staleTime: Infinity,
        gcTime: 0,
        retry: false,
    })

    const denied = useScopeFailure(datasourceId, count.error)
    useBlockStatus(scope.kind !== "version" || !denied ? undefined
        : count.error instanceof ApiError && count.error.code === "workspace_revision_conflict" ? "stale" : "failed")
    useEffect(() => {
        if (denied) return
        if (emptyPage) {
            // The last page can disappear between two reads.
            void client.resetQueries({ queryKey: key, exact: true })
            onPage(0)
        } else if (known !== undefined && (count.isFetching || count.data !== known)) {
            // A terminal page gives an exact count without another database request.
            if (count.isFetching) void client.cancelQueries({ queryKey: key, exact: true })
            client.setQueryData(key, known)
        }
    }, [client, key, known, count.data, count.isFetching, emptyPage, onPage, denied])

    function resetCount() {
        // A count started before this refresh must not settle the new page.
        const target = { queryKey: key, exact: true }
        if (denied) void client.resetQueries(target)
        else {
            void client.cancelQueries(target)
            void client.invalidateQueries(target)
        }
    }

    const blank = { rows: [], hasMore: false, versionDisplay: scope.kind === "version" ? [] : undefined }
    const result = denied ? { ...read, ...blank, status: "error" as const, pending: false, failure: denied } : read
    const inconsistent = ready && result.hasMore && count.data !== undefined && count.data <= end
    const failed = result.status === "error" || result.status === "paused"
    const total = failed || inconsistent || emptyPage ? undefined : known ?? (count.isError ? undefined : count.data)
    const totalFailed = known === undefined && !count.isFetching && (count.isError || inconsistent)

    return {
        result: {
            ...result,
            inspection: result.inspection && {
                ...result.inspection,
                secondary: known !== undefined
                    ? { label: "总条数", note: "已到最后一页，总条数由当前偏移量和返回行数计算，无需再执行计数查询。" }
                    : { label: "总条数", read: inspectionReader(client, context, componentId, filters, "total") },
            },
        },
        blank, failed, emptyPage, total, totalFailed, resetCount,
        onRetryTotal: () => { void count.refetch() },
    }
}

export function useTablePage(context: QueryContext, componentId: string, params: WorkspaceRuntimeParams,
    onPage: (offset: number) => void, enabled = true,
) {
    const read = useWorkspaceComponent(context, componentId, params, { enabled, pageInfo: true })
    const { result, blank, failed, emptyPage, total, totalFailed, resetCount, onRetryTotal } =
        usePageTotal(context, componentId, params, read, enabled, onPage)
    const previous = useDisplayedPage(context, componentId, params, result, { enabled, emptyPage, total, totalFailed })

    const initial = !previous && !failed && (result.pending || emptyPage)
    return {
        result: {
            ...result,
            ...(initial && { ...blank, status: "loading" as const, pending: true }),
            retained: Boolean(previous),
            ...(previous && {
                rows: previous.rows, defaultHidden: previous.defaultHidden, filterOptions: previous.filterOptions, disabledFields: previous.disabledFields,
                hasMore: previous.hasMore, updatedAt: previous.updatedAt, versionDisplay: previous.versionDisplay, transforms: previous.transforms,
                pending: result.pending || emptyPage, refreshing: result.refreshing || emptyPage,
                failure: result.pending ? undefined : result.failure,
            }),
            refresh(trigger?: "automatic") {
                resetCount()
                result.refresh(trigger)
            },
        },
        displayed: previous?.params ?? params,
        pagination: {
            failed: failed && !previous,
            total: previous ? previous.total : total,
            totalFailed: previous ? previous.totalFailed : totalFailed,
            onRetryTotal,
        },
    }
}
