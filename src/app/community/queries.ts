import type { PublicDatasource } from "@shared/schemas/datasource"
import type { DatasourcePreferences, DatasourceSchema } from "@shared/schemas/datasource-metadata"
import { queryOptions, type QueryClient } from "@tanstack/react-query"
import { getAiProviders } from "@/services/api/ai-settings"
import { getSources } from "@/services/api/datasources"
import { getTrashedWorkspaces, getWorkspaces } from "@/services/api/workspaces"

export const workspaceListQuery = queryOptions({ queryKey: ["live-workspaces"], queryFn: getWorkspaces })
export const workspaceTrashQuery = queryOptions({ queryKey: ["trashed-workspaces"], queryFn: getTrashedWorkspaces })
export const workspaceDetailKey = (id: string | null) => ["live-workspace", id] as const

const workspaceChannel = "shuriva.workspace-catalog"
function refreshWorkspaceLists(client: QueryClient) {
    return Promise.all([workspaceListQuery, workspaceTrashQuery].map(({ queryKey }) => client.invalidateQueries({ queryKey })))
}

export function subscribeToWorkspaceChanges(client: QueryClient) {
    if (typeof BroadcastChannel === "undefined") return
    const channel = new BroadcastChannel(workspaceChannel)
    channel.onmessage = event => {
        const message = event.data
        if (typeof message?.sender !== "string" || message.sender === sender) return
        if (typeof message.removedId === "string") void client.resetQueries({ queryKey: workspaceDetailKey(message.removedId) })
        void refreshWorkspaceLists(client)
    }
    return () => channel.close()
}

export function notifyWorkspaceChanges(client: QueryClient, removedId?: string) {
    if (typeof BroadcastChannel !== "undefined") {
        const channel = new BroadcastChannel(workspaceChannel)
        channel.postMessage({ sender, removedId })
        channel.close()
    }
    return refreshWorkspaceLists(client)
}
export const datasourceListQuery = queryOptions({ queryKey: ["live-sources"], queryFn: getSources })
export const providerListQuery = queryOptions({ queryKey: ["live-ai-providers"], queryFn: getAiProviders, retry: false })
export const workspaceResultsKey = (datasourceId: string) => ["live-workspace-query", datasourceId] as const

// A reset also invalidates pages still visible while a replacement query is pending.
// Cancelling an individual query (for example, typing a new filter) does not.
type SourceReset = "source" | "rule"
type ResetReason = "results" | SourceReset
type ResetListener = (client: QueryClient, datasourceId: string, reason: ResetReason) => void
const resetListeners = new Set<ResetListener>()

export function onWorkspaceResultsReset(listener: ResetListener) {
    resetListeners.add(listener)
    return () => { resetListeners.delete(listener) }
}

// Row writes and stale workspace revisions invalidate displayed results, not
// the source permissions and structure that an assistant conversation relies on.
export function onSourceScopeReset(listener: (client: QueryClient, datasourceId: string, reason: SourceReset) => void) {
    return onWorkspaceResultsReset((client, id, reason) => {
        if (reason !== "results") listener(client, id, reason)
    })
}

export function resetWorkspaceResults(client: QueryClient, id: string, reason: ResetReason = "results") {
    void client.resetQueries({ queryKey: workspaceResultsKey(id) })
    clearWorkspaceSelections(client, id, reason)
}

export function rejectWorkspaceResults(client: QueryClient, id: string) {
    const queryKey = workspaceResultsKey(id)
    // A failed refresh can still own its last successful result. Drop only that data
    // so the original error remains visible and does not trigger a retry loop.
    for (const query of client.getQueryCache().findAll({ queryKey })) {
        if (query.state.status === "error" && query.state.data !== undefined) {
            query.setState({ data: undefined, dataUpdatedAt: 0 })
        }
    }
    // Cancel pre-revocation requests, including pending page transitions. Only
    // mounted, enabled siblings are read again under the current permissions.
    void client.resetQueries({ queryKey, predicate: query => query.state.status !== "error" })
    clearWorkspaceSelections(client, id, "source")
}

export function clearWorkspaceSelections(client: QueryClient, id: string, reason: ResetReason = "results") {
    for (const listener of resetListeners) listener(client, id, reason)
}

export const schemaQueryKey = (id: string) => ["datasource-schema", id] as const
export const connectionCheckKey = (id: string) => ["source-connection-check", id] as const
export const grantQueryKey = (id: string, table?: string) => table ? ["sql-grant", id, table] : ["sql-grant", id]
const sender = Math.random().toString(36)

export function subscribeToSourceChanges(client: QueryClient) {
    if (typeof BroadcastChannel === "undefined") return
    const channel = new BroadcastChannel("shuriva.source.preferences")
    channel.onmessage = event => {
        const message = event.data
        if (typeof message?.id !== "string" || message.sender === sender) return
        void client.resetQueries({ queryKey: grantQueryKey(message.id, message.kind === "grant" ? message.table : undefined) })
        if (message.kind === "grant") return
        if (message.kind === "removed" || message.kind === "connection") {
            void client.resetQueries({ queryKey: connectionCheckKey(message.id) })
            void client.invalidateQueries({ queryKey: datasourceListQuery.queryKey })
            void client.resetQueries({ queryKey: schemaQueryKey(message.id) })
            resetWorkspaceResults(client, message.id, "source")
            return
        }
        if (message.kind !== "descriptions") resetWorkspaceResults(client, message.id, message.kind === "rule" ? "rule" : "source")
        void client.invalidateQueries({ queryKey: schemaQueryKey(message.id) })
    }
    return () => channel.close()
}

export function updateSourcePreferencesCache(client: QueryClient, source: PublicDatasource, preferences: DatasourcePreferences) {
    const queryKey = schemaQueryKey(source.id)
    const previous = client.getQueryData<DatasourceSchema>(queryKey)
    const relationsChanged = JSON.stringify(previous?.preferences.relations) !== JSON.stringify(preferences.relations)
    const scopeChanged = JSON.stringify(previous?.preferences.aiScope) !== JSON.stringify(preferences.aiScope)
    const accessChanged = JSON.stringify(previous?.preferences.access) !== JSON.stringify(preferences.access)
    const rulesChanged = JSON.stringify(previous?.preferences.semantics) !== JSON.stringify(preferences.semantics)
    if (relationsChanged || scopeChanged || accessChanged || rulesChanged) {
        resetWorkspaceResults(client, source.id, "source")
    }
    if (previous) client.setQueryData(queryKey, { ...previous, preferences })
    if (accessChanged || rulesChanged || relationsChanged) void client.invalidateQueries({ queryKey })
    notifySourceChange(client, source.id)
}

type Change = "preferences" | "removed" | "connection" | "descriptions" | "grant" | "rule"

export function notifySourceChange(client: QueryClient, id: string, kind: Change = "preferences") {
    // Metadata revisions affect write grants even when a description edit leaves query results valid.
    void client.resetQueries({ queryKey: grantQueryKey(id) })
    broadcast(id, kind)
}

export function notifyGrantChange(id: string, table: string) {
    broadcast(id, "grant", table)
}

function broadcast(id: string, kind: Change, table?: string) {
    if (typeof BroadcastChannel !== "undefined") {
        const channel = new BroadcastChannel("shuriva.source.preferences")
        channel.postMessage({ id, sender, kind, table })
        channel.close()
    }
}

export function refreshSourceContent(client: QueryClient, id: string, kind: "preferences" | "connection" | "rule" = "preferences") {
    // After a replacement or rebind, the previous table list and revision cannot be reused.
    void client.resetQueries({ queryKey: schemaQueryKey(id) })
    resetWorkspaceResults(client, id, kind === "rule" ? "rule" : "source")
    if (kind === "connection") {
        void client.resetQueries({ queryKey: connectionCheckKey(id) })
        void client.invalidateQueries({ queryKey: datasourceListQuery.queryKey })
    }
    notifySourceChange(client, id, kind)
}
