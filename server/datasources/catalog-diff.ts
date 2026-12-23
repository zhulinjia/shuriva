import { createHash } from "node:crypto"
import type { DatasourceTable, SchemaRead } from "../../shared/schemas/datasource-metadata.js"

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

export function tableFingerprint(table: DatasourceTable) {
    return digest([table.name, table.partitioned ? "partitioned" : table.kind, table.columns.map(c => [
        c.name, c.type, c.nullable, c.primaryKeyPosition, c.generated, c.hasDefault, c.indexed, c.unique,
        ...(c.unsigned || c.precision != null || c.scale != null || c.maxLength || c.enumValues
            ? [c.unsigned, c.precision, c.scale, c.maxLength, c.enumValues] : []),
    ]), (table.relations ?? []).map(r => JSON.stringify([r.toSchema, r.toTable, r.sameDatasource, r.mappings])).sort()])
}

export function snapshot(schema: SchemaRead) {
    const tables = schema.tables.map(table => ({ name: table.name, digest: tableFingerprint(table) }))
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    return { version: digest(tables), tables }
}
export type Baseline = ReturnType<typeof snapshot>

export function compareCatalog(schema: SchemaRead, baseline?: Baseline) {
    const current = snapshot(schema)
    const complete = !schema.warnings.length
    const previous = new Map(baseline?.tables.map(t => [t.name,t.digest]))
    const names = new Set(current.tables.map(t => t.name))
    return {
        version: current.version, baseline: baseline?.version, complete,
        added: current.tables.filter(t => !previous.has(t.name)).map(t => t.name),
        removed: complete ? [...previous.keys()].filter(name => !names.has(name)) : [],
        changed: current.tables.filter(t => previous.has(t.name) && previous.get(t.name) !== t.digest).map(t => t.name),
    }
}
