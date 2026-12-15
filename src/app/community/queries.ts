import type { PublicDatasource } from "@shared/schemas/datasource"
import type { DatasourcePreferences, DatasourceSchema } from "@shared/schemas/datasource-metadata"
import { queryOptions, type QueryClient } from "@tanstack/react-query"
import { getAiProviders } from "@/services/api/ai-settings"
import { getSources } from "@/services/api/datasources"
import { getWorkspaces } from "@/services/api/workspaces"

export const workspaceListQuery = queryOptions({ queryKey: ["live-workspaces"], queryFn: getWorkspaces })
export const datasourceListQuery = queryOptions({ queryKey: ["live-sources"], queryFn: getSources })
export const providerListQuery = queryOptions({ queryKey: ["live-ai-providers"], queryFn: getAiProviders, retry: false })
export const workspaceResultsKey = (datasourceId: string) => ["live-workspace-query", datasourceId] as const

export const schemaQueryKey = (id: string) => ["datasource-schema", id] as const

export function updateSourcePreferencesCache(client: QueryClient, source: PublicDatasource, preferences: DatasourcePreferences) {
    const queryKey = schemaQueryKey(source.id)
    const previous = client.getQueryData<DatasourceSchema>(queryKey)
    const relationsChanged = JSON.stringify(previous?.preferences.relations) !== JSON.stringify(preferences.relations)
    const scopeChanged = JSON.stringify(previous?.preferences.aiScope) !== JSON.stringify(preferences.aiScope)
    if (relationsChanged || scopeChanged) {
        void client.resetQueries({ queryKey: workspaceResultsKey(source.id) })
    }
    if (previous) client.setQueryData(queryKey, { ...previous, preferences })
}

export function refreshSourceContent(client: QueryClient, id: string) {
    // After a replacement or rebind, the previous table list and revision cannot be reused.
    void client.resetQueries({ queryKey: schemaQueryKey(id) })
    void client.resetQueries({ queryKey: workspaceResultsKey(id) })
}
