import { createHash } from "node:crypto"
import { isApiEngine, type DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { DatasourcePreferences, DatasourceRelation, DatasourceTable } from "../../shared/schemas/datasource-metadata.js"
import { datasourceFieldType } from "./field-capabilities.js"

export type QueryRelation = Pick<DatasourceRelation, "fromTable" | "toTable" | "mappings"> & {
    id?: string
    source?: "database" | "user"
    description?: string
}

// Constraint names are optional in SQLite and can be reused after changing a mapping.
// Use a deterministic, source-bound UUIDv8 over the actual endpoints instead.
export function foreignKeyId(datasourceId: string, relation: QueryRelation) {
    const pairs = relation.mappings.map(({ from, to }) => [from, to])
    const signature = JSON.stringify([datasourceId, relation.fromTable, relation.toTable, pairs])
    const bytes = createHash("sha256").update(signature).digest()
    bytes[6] = (bytes[6]! & 0x0f) | 0x80
    bytes[8] = (bytes[8]! & 0x3f) | 0x80
    return [bytes.subarray(0, 4), bytes.subarray(4, 6), bytes.subarray(6, 8), bytes.subarray(8, 10), bytes.subarray(10, 16)]
        .map((part) => part.toString("hex")).join("-")
}

/** File imports enforce unique lookup keys when validating and replacing the snapshot.
 * Live database mappings have to cover a current primary key, even for a user-defined relationship. */
export function supportsLookup(base: DatasourceTable, target: DatasourceTable, relation: QueryRelation, engine: DatasourceEngine) {
    if (isApiEngine(engine)) return false
    const { mappings } = relation
    if (!mappings.length || mappings.length > 20 || new Set(mappings.map(({ from }) => from)).size !== mappings.length ||
        new Set(mappings.map(({ to }) => to)).size !== mappings.length) return false
    if (engine !== "file") {
        const keys = target.columns.filter((column) => column.primaryKeyPosition).sort((a, b) => a.primaryKeyPosition! - b.primaryKeyPosition!)
        if (target.kind === "view" || keys.length !== mappings.length ||
            !keys.every((column, i) => column.primaryKeyPosition === i + 1 && mappings.some(({ to }) => to === column.name))) return false
    }
    return mappings.every(({ from, to }) => {
        const left = base.columns.find((column) => column.name === from)
        const right = target.columns.find((column) => column.name === to)
        if (!left || !right) return false
        if (engine === "file") return relation.source !== "database"
        const type = datasourceFieldType(left.type, engine)
        if (type && type === datasourceFieldType(right.type, engine)) return true
        return engine === "postgresql" && left.type === "uuid" && right.type === "uuid"
    })
}

/** Keep visible relationship notes even if the mapping is not suitable for a lookup.
 * Only executable relationships receive an id. Callers pass the schema of one source. */
export function getQueryRelations(
    tables: readonly DatasourceTable[],
    saved: readonly DatasourcePreferences["relations"][number][],
    engine: DatasourceEngine,
    datasourceId: string,
) {
    const byName = new Map(tables.map((table) => [table.name, table]))
    const result: (QueryRelation & { source: "database" | "user" })[] = []
    const ids = new Map<string, QueryRelation>()
    function add(relation: QueryRelation, source: "database" | "user") {
        const base = byName.get(relation.fromTable)
        const target = byName.get(relation.toTable)
        if (!base || !target || !relation.mappings.length || !relation.mappings.every(({ from, to }) =>
            base.columns.some((column) => column.name === from) && target.columns.some((column) => column.name === to))) return
        const item: QueryRelation & { source: "database" | "user" } = {
            source, fromTable: base.name, toTable: target.name, mappings: relation.mappings,
            ...(relation.description ? { description: relation.description } : {}),
        }
        if (supportsLookup(base, target, item, engine)) {
            const id = source === "database" ? foreignKeyId(datasourceId, item) : relation.id
            if (id) {
                const existing = ids.get(id)
                if (existing && existing.source === "database" && source === "database") return
                if (existing) delete existing.id
                else {
                    item.id = id
                    ids.set(id, item)
                }
            }
        }
        result.push(item)
    }
    for (const table of tables) {
        for (const relation of table.relations ?? []) {
            if (relation.sameDatasource && relation.fromTable === table.name) add(relation, "database")
        }
    }
    for (const relation of saved) add(relation, "user")
    return result
}
