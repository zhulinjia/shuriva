import type { DatasourcePreferences, DatasourceTable } from "@shared/schemas/datasource-metadata"

type TableNote = DatasourcePreferences["tables"][number]

export class SchemaFieldIndex {
    readonly #fieldsByTable: Map<string, Set<string>>
    readonly #checksByColumns = new WeakMap<TableNote["columns"], { table: string; stale: boolean }>()

    constructor(tables: readonly DatasourceTable[]) {
        this.#fieldsByTable = new Map(tables.map((table) => [table.name, new Set(table.columns.map((column) => column.name))]))
    }

    hasTable(name: string) {
        return this.#fieldsByTable.has(name)
    }

    hasColumn(table: string, name: string) {
        return this.#fieldsByTable.get(table)?.has(name) === true
    }

    isStaleNote(note: TableNote) {
        const fields = this.#fieldsByTable.get(note.name)
        if (!fields) return true
        // A table description edit keeps its column notes, as do edits to other tables.
        const checked = this.#checksByColumns.get(note.columns)
        if (checked?.table === note.name) return checked.stale
        const stale = note.columns.some((column) => !fields.has(column.name))
        this.#checksByColumns.set(note.columns, { table: note.name, stale })
        return stale
    }
}
