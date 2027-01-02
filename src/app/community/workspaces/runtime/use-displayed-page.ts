import { useEffect, useState } from "react"
import { hashKey, useQueryClient } from "@tanstack/react-query"
import type { WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { BlockResult } from "@/components/workspace-blocks/shared/types"
import { browserSession } from "@/services/api/session-lifecycle"
import { onWorkspaceResultsReset } from "../../queries"
import type { QueryContext } from "./use-workspace-component"

type PageInfo = { total?: number; totalFailed: boolean }
type DisplayedPage = PageInfo & Pick<BlockResult, "rows" | "defaultHidden" | "defaultSorts" | "filterOptions" | "disabledFields" | "hasMore" | "updatedAt" | "history" | "transforms"> & {
    scope: string
    params: WorkspaceRuntimeParams
}

// Keep just the last confirmed page in this mounted table. Never publish it as the
// response for another query, or let it drive counts, empty-page redirects or writes.
export function useDisplayedPage(
    { datasourceId, scope }: QueryContext, componentId: string, params: WorkspaceRuntimeParams, result: BlockResult,
    { enabled, emptyPage, total, totalFailed }: PageInfo & { enabled: boolean; emptyPage: boolean },
) {
    const [page, setPage] = useState<DisplayedPage>()
    const client = useQueryClient()
    const identity = hashKey([datasourceId, browserSession.generation, scope, componentId, params.parent, params.link, result.transformScope, result.dayRevision])

    // A source can be replaced or rebound even while the next page is in flight.
    useEffect(() => onWorkspaceResultsReset((owner, id) => {
        if (owner === client && id === datasourceId) setPage(undefined)
    }), [client, datasourceId])

    // Old responses cannot outlive their original leases while a new read is stalled.
    useEffect(() => {
        if (!page?.transforms || !(result.pending || result.failure || emptyPage)) return
        const deadline = Math.min(...[...page.transforms.values()].map((item) => item.state === "ready" ? item.deadline : 0))
        const timer = window.setTimeout(() => setPage((old) => old === page ? undefined : old), Math.max(0, deadline - performance.now()))
        return () => clearTimeout(timer)
    }, [page, emptyPage, result.pending, result.failure])

    if (enabled && result.status === "ready" && !result.pending && !emptyPage) {
        if (result.transforms && [...result.transforms.values()].some((item) =>
            item.state !== "ready")) {
            if (page) setPage(undefined)
            return
        }
        const { rows, hasMore, updatedAt, history, transforms, defaultHidden, defaultSorts, filterOptions, disabledFields } = result
        if (page?.scope !== identity || page.rows !== rows || page.history !== history || page.defaultSorts !== defaultSorts
            || page.transforms !== transforms || page.updatedAt !== updatedAt || page.hasMore !== hasMore
            || page.total !== total || page.totalFailed !== totalFailed || hashKey([page.params]) !== hashKey([params])) {
            setPage({ scope: identity, params, rows, hasMore, updatedAt, history, transforms, defaultHidden, defaultSorts, filterOptions, disabledFields, total, totalFailed })
        }
        return
    }
    if (!page) return
    const retain = result.failure ? result.failure.transient : result.pending || emptyPage
    const authorized = !page.transforms || [...page.transforms.values()].every((field) =>
        field.state === "ready")
    if (enabled && page.scope === identity && retain && authorized && result.status !== "paused") return page
    setPage(undefined)
}
