import type { DatasourceColumn, DatasourcePreferences, DatasourceTable } from "@shared/schemas/datasource-metadata"
import { tablePolicy, type SourceAccess, type TableAccess, type FieldAccess } from "../../../../shared/schemas/source-access.js"
import { autoAllowsAiValues, selectableTable as selectable } from "../../../../shared/datasource-metadata.js"

export { selectable }

export function fieldContext(table: DatasourceTable, { access }: Pick<DatasourcePreferences, "access">, stale: boolean) {
    const rule = tablePolicy(access, table.name)
    const available = selectable(table) && !!rule && !stale
    const columns = new Map(rule?.columns.map(c => [c.name, c]))
    return { rule, available, inspect(column: DatasourceColumn) {
        const field = columns.get(column.name)
        return { readable: available && !!field, allowAiValues: available && field?.allowAiValues === true }
    } }
}

export type FieldContext = ReturnType<typeof fieldContext>

function readOnly(name: string): FieldAccess {
    return { name, allowAiValues: false, permissionOrigin: "user" }
}

// Bulk actions capture only the current objects. Newly discovered fields remain unselected.
export function selectTables(access: SourceAccess, tables: DatasourceTable[], enabled: boolean) {
    const entries = new Map(access.tables.map(table => [table.name, table]))
    for (const table of tables) {
        if (!enabled) entries.delete(table.name)
        else if (selectable(table) && !entries.has(table.name)) {
            entries.set(table.name, { name: table.name, columns: table.columns.map(({ name }) => readOnly(name)) })
        }
    }
    return { ...access, tables: [...entries.values()] }
}

export function selectColumns(access: SourceAccess, table: string, names: string[], change: "read" | "values", enabled: boolean) {
    const selected = new Set(names)
    function update(item: TableAccess): TableAccess {
        if (item.name !== table) return item
        if (change === "values") return { ...item, columns: item.columns.map(column =>
            selected.has(column.name) ? { ...column, allowAiValues: enabled, permissionOrigin: "user" } : column) }
        const columns = new Map(item.columns.map(c => [c.name, c]))
        for (const name of names) {
            if (!enabled) columns.delete(name)
            else if (!columns.has(name)) columns.set(name, readOnly(name))
        }
        return { ...item, columns: [...columns.values()] }
    }
    return { ...access, tables: access.tables.map(update) }
}

export function restoreRecommendations(previous: DatasourcePreferences, table: string, names: string[]): DatasourcePreferences {
    const selected = new Set(names)
    const notes = previous.tables.find(item => item.name === table)
    const analysis = new Map(notes?.columns.map(column => [column.name, column.analysis]))
    const tables = previous.access.tables.map((item): TableAccess => {
        if (item.name !== table) return item
        return { ...item, columns: item.columns.map(column => {
            const result = analysis.get(column.name)
            if (!result || !selected.has(column.name)) return column
            return { ...column, allowAiValues: autoAllowsAiValues(result), permissionOrigin: "auto" }
        }) }
    })
    return { ...previous, access: { ...previous.access, tables } }
}
