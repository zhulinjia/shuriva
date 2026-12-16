import type { DatasourcePreferences, DatasourceSchema, DatasourceTable } from "@shared/schemas/datasource-metadata"
export type SourceSettings = {
    id: string
    current: DatasourceSchema
    preferences: DatasourcePreferences
    change: (update: (value: DatasourcePreferences) => DatasourcePreferences) => void
    hasDraft: boolean
}
export type TableSettings = SourceSettings & { table: DatasourceTable }
export const selectStyle = "h-8 min-w-0 max-w-full rounded-md border bg-background px-2 text-sm"
