import type { DatasourcePreferences, DatasourceTable } from "./schemas/datasource-metadata.js"

export function emptyDatasourcePreferences(): DatasourcePreferences {
    return { revision: 0, tables: [], relations: [], aiScope: { mode: "all", tables: [] } }
}

export function aiFieldSelection(scope: DatasourcePreferences["aiScope"]) {
    const selection = new Map(scope.tables.map(t => [t.name, new Set(t.columns)]))
    const tables = new Set(scope.excludedTables)
    const excluded = new Map(scope.excluded?.map(t => [t.name, new Set(t.columns)]))
    return (table: string, name: string) => !tables.has(table) && !excluded.get(table)?.has(name) &&
        (scope.mode === "all" || selection.get(table)?.has(name) === true)
}

export function getWorkspacePrimaryKey(table: DatasourceTable) {
    if (table.kind === "view") return undefined
    const keys = table.columns.filter(column => column.primaryKeyPosition)
    return keys.length === 1 && keys[0]?.primaryKeyPosition === 1 && keys[0].nullable !== true ? keys[0] : undefined
}
