import { snapshot } from "./catalog-diff.js"
import { controlField } from "./field-capabilities.js"
import { aiFieldSelection, blocksRecordWrites } from "../../shared/datasource-metadata.js"
import type { DatasourcePreferences, DatasourceTable, DatasourceSchema, SchemaRead } from "../../shared/schemas/datasource-metadata.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import { getQueryRelations } from "./query-relations.js"
import { effectiveAccess } from "./access-policy.js"

/** Do not retain hidden key names in generation state or mistake a partial key for no key. */
export function completeKeyTables(physical: readonly DatasourceTable[], visible: readonly DatasourceTable[]) {
    const tables = new Map(physical.map(table => [table.name, table]))
    return visible.flatMap(table => {
        const base = tables.get(table.name)
        if (!base || table.columns.filter(c => c.primaryKeyPosition).length !== base.columns.filter(c => c.primaryKeyPosition).length) return []
        // Carry only a server-side veto, never a hidden field name or the reason for the restriction.
        return [blocksRecordWrites(base) ? { ...table, recordWriteBlocked: true } : table]
    })
}

// Keep typed choices on the server, outside both the model projection and
// catalog responses. Attach only to fields already eligible for filtering.
export function bindingTables(physical: readonly DatasourceTable[], visible: readonly DatasourceTable[]) {
    const definitions = new Map(physical.map(t => [t.name, t]))
    return visible.map(table => {
        const columns = definitions.get(table.name)?.columns
        if (!columns?.some(c => c.enumValues) && !table.columns.some(c => c.unverifiedDescription)) return table
        const labels = new Map(columns?.map(c => [c.name, c.enumValues]))
        return { ...table, columns: table.columns.map(projected => {
            // Strip untrusted prose before resolving derived fields and lookup aliases.
            const column = projected.unverifiedDescription ? { ...projected, description: undefined } : projected
            const values = labels.get(column.name)
            return values ? { ...column, enumValues: values } : column
        }) }
    })
}

/** Limit the model context on the server, including relation endpoints and their fields. */
export function buildAiMetadata(
    schema: SchemaRead,
    preferences: DatasourcePreferences,
    engine: DatasourceEngine,
    datasourceId: string,
) {
    const access = effectiveAccess(preferences.access, schema.tables)
    const selected = aiFieldSelection(access, schema.tables)
    const notes = new Map(preferences.tables.map((table) => [table.name, table]))
    const tables = schema.tables.flatMap((table) => {
        const note = notes.get(table.name)
        const columnNotes = new Map(note?.columns.map((column) => [column.name, column]) ?? [])
        const visible = table.columns.filter(column => selected(table.name, column.name))
        const hasCompleteKey = table.columns.every(c => !c.primaryKeyPosition || visible.includes(c))
        const columns = visible.map((column) => {
            const annotation = !table.api ? columnNotes.get(column.name) : undefined
            const description = table.api ? column.description : annotation?.description || column.comment
            const unverified = description && annotation?.description && annotation.origin !== "user"
            return {
                name: column.name,
                type: column.type,
                ...(column.unsigned && { unsigned: column.unsigned }),
                ...(column.precision != null && { precision: column.precision }),
                ...(column.scale != null && { scale: column.scale }),
                ...(column.maxLength && { maxLength: column.maxLength }),
                ...(column.nullable === undefined ? {} : { nullable: column.nullable }),
                ...(hasCompleteKey && column.primaryKeyPosition ? { primaryKeyPosition: column.primaryKeyPosition } : {}),
                ...(unverified ? { description: "未核实说明 " + description, unverifiedDescription: true as const }
                    : description ? { description } : {}),
            }
        })
        if (!columns.length) return []
        const hint = note?.description && note.origin !== "user" ? "未核实说明 " + note.description : note?.description
        const description = table.api ? table.description : hint || table.comment
        const api = table.api && {
            ...table.api,
            sort: table.api.sort.filter(key => columns.some(c => c.name === key)),
            identity: columns.some(c => c.name === table.api?.identity) ? table.api.identity : undefined,
        }
        return [{ name: table.name, kind: table.kind, ...(api ? { api } : {}),
            ...(description ? { description } : {}), columns }]
    })
    const allowedTables = new Map(tables.map((table) => [table.name,
        new Set(table.columns.map(column => column.name))]))
    const relations = getQueryRelations(schema.tables, preferences.relations, engine, datasourceId)
        .filter(({ fromTable, toTable, mappings }) => {
            const from = allowedTables.get(fromTable)
            const to = allowedTables.get(toTable)
            return from && to && mappings.every((mapping) => mapping.to !== null && from.has(mapping.from) && to.has(mapping.to))
        })
    return { tables: tables satisfies DatasourceTable[], relations }
}

export type DescriptionTarget = {
    index: number
    table: string
    field?: string
    type?: string
    primaryKeyPosition?: number
    nullable?: boolean
    unique?: boolean
    generated?: boolean
    preserveDescription?: boolean
}

export function missingDescriptions(schema: DatasourceSchema, id: string, engine: DatasourceEngine, limit: number, tableName?: string,
    reanalyze = false, skipFields = 0) {
    const allowed = buildAiMetadata(schema, schema.preferences, engine, id)
    const targets: DescriptionTarget[] = []
    let eligible = false
    let total = 0
    function add(target: Omit<DescriptionTarget, "index">) {
        total++
        if (total <= limit) targets.push({ index: total, ...target })
    }
    const originals = new Map(schema.tables.map(table => [table.name, table]))
    const notes = new Map(schema.preferences.tables.map(table => [table.name, table]))
    // A driver may return tables in a different order without changing the catalog fingerprint.
    const tables = reanalyze ? allowed.tables.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : allowed.tables
    for (const table of tables) {
        if (tableName !== undefined && table.name !== tableName) continue
        const columns = table.columns
        if (!columns.length) continue
        eligible = true
        const note = notes.get(table.name)
        const original = originals.get(table.name)!
        if (!note?.description.trim() && !original.commentOmitted && !original.comment?.trim()) add({ table: table.name })
        const prior = new Map(note?.columns.map(item => [item.name, item]))
        const physical = new Map(original.columns.map(item => [item.name, item]))
        for (const column of columns) {
            // Table descriptions drop out as they are filled. Reanalysis offsets count only fields.
            if (reanalyze && skipFields > 0) {
                skipFields--
                continue
            }
            const source = physical.get(column.name)!
            const saved = prior.get(column.name)
            const documented = !!(saved?.description.trim() || source.commentOmitted || source.comment?.trim())
            if (documented && saved?.analysis?.dictionary !== undefined && !reanalyze) continue
            // Native type strings can contain literal enum values. Only send our normalized type.
            add({
                table: table.name, field: column.name, type: source.enumValues ? "enum" : controlField(column.type, engine)?.kind ?? "other",
                ...(column.primaryKeyPosition && { primaryKeyPosition: column.primaryKeyPosition }),
                ...(column.nullable != null && { nullable: column.nullable }),
                ...(source.unique && { unique: true }), ...(source.generated && { generated: true }),
                ...(documented && { preserveDescription: true }),
            })
        }
    }
    return { targets, total, eligible, structure: snapshot(schema).version }
}
