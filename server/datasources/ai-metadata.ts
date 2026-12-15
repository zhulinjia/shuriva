import type { DatasourcePreferences, DatasourceTable, SchemaRead } from "../../shared/schemas/datasource-metadata.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import { getQueryRelations } from "./query-relations.js"

/** Do not retain hidden key names in generation state or mistake a partial key for no key. */
export function completeKeyTables(physical: readonly DatasourceTable[], visible: readonly DatasourceTable[]) {
    const keySizes = new Map(physical.map(({ name, columns }) => [name, columns.filter((c) => c.primaryKeyPosition).length]))
    return visible.filter(({ name, columns }) => columns.filter((c) => c.primaryKeyPosition).length === keySizes.get(name))
}

/** Limit the model context on the server, including relation endpoints and their fields. */
export function buildAiMetadata(
    schema: SchemaRead,
    preferences: DatasourcePreferences,
    engine: DatasourceEngine,
    datasourceId: string,
) {
    const selection = new Map(preferences.aiScope.tables.map((table) => [table.name, new Set(table.columns)]))
    const notes = new Map(preferences.tables.map((table) => [table.name, table]))
    const tables = schema.tables.flatMap((table) => {
        const allowed = preferences.aiScope.mode === "all" ? null : selection.get(table.name)
        if (allowed === undefined) return []
        const note = notes.get(table.name)
        const columnNotes = new Map(note?.columns.map((column) => [column.name, column.description]) ?? [])
        const hasCompleteKey = !allowed || table.columns.every((column) => !column.primaryKeyPosition || allowed.has(column.name))
        const columns = table.columns
            .filter((column) => allowed === null || allowed.has(column.name))
            .map((column) => {
                const description = columnNotes.get(column.name) || column.comment || undefined
                return {
                    name: column.name,
                    type: column.type,
                    ...(column.nullable === undefined ? {} : { nullable: column.nullable }),
                    ...(hasCompleteKey && column.primaryKeyPosition ? { primaryKeyPosition: column.primaryKeyPosition } : {}),
                    ...(description ? { description } : {}),
                }
            })
        if (!columns.length) return []
        const description = note?.description || table.comment || undefined
        return [{ name: table.name, kind: table.kind, ...(description ? { description } : {}), columns }]
    })
    const allowedTables = new Map(tables.map((table) => [table.name, new Set(table.columns.map((column) => column.name))]))
    const relations = getQueryRelations(schema.tables, preferences.relations, engine, datasourceId)
        .filter(({ fromTable, toTable, mappings }) => {
            const from = allowedTables.get(fromTable)
            const to = allowedTables.get(toTable)
            return from && to && mappings.every((mapping) => mapping.to !== null && from.has(mapping.from) && to.has(mapping.to))
        })
    return { tables: tables satisfies DatasourceTable[], relations }
}
