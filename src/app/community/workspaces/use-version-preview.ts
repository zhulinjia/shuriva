import { useCallback, useId, useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { ApiError } from "@/services/api/http"
import { browserSession } from "@/services/api/session-lifecycle"
import { getVersionPreview, type VersionPreviewTarget } from "@/services/api/workspaces"
import type { BlockStatus } from "@/components/workspace-blocks/shared/block-status"
import type { VersionReadScope } from "./runtime/use-workspace-component"

function isConflict(error: unknown) {
    return error instanceof ApiError && error.code === "workspace_revision_conflict"
}

export function useVersionPreview({ id, revision, targetRevision }: VersionPreviewTarget, available: boolean) {
    const instance = useId()
    // Parent-row selections are tied to the identity of this scope across loading and rendering transitions.
    const version = useMemo(() => ({ id, revision, targetRevision }), [id, revision, targetRevision])
    const [checks, setChecks] = useState({ loading: 0, ready: 0, failed: 0, stale: 0 })
    const register = useCallback((status: BlockStatus) => {
        setChecks((current) => ({ ...current, [status]: current[status] + 1 }))
        return () => setChecks((current) => ({ ...current, [status]: current[status] - 1 }))
    }, [])
    const layout = useQuery({
        queryKey: ["workspace-version-preview", browserSession.generation, instance, version],
        queryFn: ({ signal }) => getVersionPreview(version, signal),
        enabled: available,
        gcTime: 0,
        networkMode: "always",
        retry: false,
        refetchOnWindowFocus: false,
    })
    const filterCounts = layout.data?.filterCounts
    const displayColumns = layout.data?.displayColumns
    const previewScope = useMemo<VersionReadScope | undefined>(() => filterCounts && displayColumns
        ? { kind: "version", instance, version, filterCounts, displayColumns }
        : undefined, [instance, version, filterCounts, displayColumns])
    return {
        scope: previewScope,
        register,
        layout,
        stale: isConflict(layout.error) || checks.stale > 0,
        failed: layout.isError || checks.failed > 0,
        ready: layout.isSuccess && !layout.isFetching && checks.ready > 0 && !checks.loading && !checks.failed && !checks.stale,
    }
}
