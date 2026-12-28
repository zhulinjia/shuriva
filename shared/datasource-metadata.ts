import type { DatasourcePreferences, DatasourceTable, FieldAnalysis } from "./schemas/datasource-metadata.js"
import { identifier } from "./schemas/table-query.js"

export function autoAllowsAiValues(analysis?: FieldAnalysis) {
    return analysis?.sensitivity === "normal"
}

export function emptyDatasourcePreferences(): DatasourcePreferences {
    return { revision: 0, tables: [], relations: [], access: { version: 3, tables: [] } }
}

export function selectableTable(table: Pick<DatasourceTable, "name" | "kind" | "partitioned">) {
    return table.kind !== "unknown" && !table.partitioned && identifier.safeParse(table.name).success
}

// The three write drivers check the physical table, including columns outside the read projection.
export function blocksRecordWrites(table: Pick<DatasourceTable, "kind" | "partitioned" | "columns">) {
    return table.kind !== "table" || !!table.partitioned || table.columns.some(column => column.generated)
}

export function aiFieldSelection(access: DatasourcePreferences["access"], tables: readonly DatasourceTable[] = []) {
    const apis = new Map(tables.filter(t => t.api).map(t => [t.name, new Set(t.apiAiFields)]))
    const selected = new Map(access.tables.map(table => [
        table.name, new Set(table.columns.filter(column => apis.get(table.name)?.has(column.name) ?? true).map(column => column.name)),
    ]))
    return (table: string, name: string) => selected.get(table)?.has(name) === true
}

export function getWorkspacePrimaryKey(table: DatasourceTable) {
    if (table.kind === "view") return undefined
    const keys = table.columns.filter(column => column.primaryKeyPosition)
    return keys.length === 1 && keys[0]?.primaryKeyPosition === 1 && keys[0].nullable !== true ? keys[0] : undefined
}
