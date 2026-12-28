import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { PROFILE_LIMIT, type SuggestedRelation } from "../../shared/schemas/source-insights.js"
import { fieldPolicy } from "../../shared/schemas/source-access.js"
import { effectiveAccess, physicalTable, restricted } from "./access-policy.js"
import { requireAnalysis } from "./field-profile.js"
import type { CompiledQuery, Datasource } from "./contracts.js"
import { sqlDialect } from "./dialects/sql.js"
import { supportsLookup } from "./query-relations.js"

const normalize = (name: string) => name.toLowerCase().replace(/[_ -]/g, "")
const key = (r: { fromTable: string; toTable: string; mappings: { from: string; to: string | null }[] }) =>
    JSON.stringify([r.fromTable, r.toTable, r.mappings.map(m => [m.from, m.to])])

// Suggestions do not have a relation id and cannot be bound to a query.
export function suggestRelations(schema: DatasourceSchema, engine: DatasourceEngine) {
    if (schema.warnings.length || engine === "file") return []
    let access
    try { access = effectiveAccess(schema.preferences.access, schema.tables) }
    catch { return [] } // The manager must remain usable when an existing policy is stale.
    const rules = new Map(access?.tables.map(rule => [rule.name, rule]))
    const eligible = (table: string, field: string) => {
        const rule = rules.get(table)
        const col = fieldPolicy(rule, field)
        return !!col
    }
    const existing = new Set([...schema.preferences.relations, ...schema.tables.flatMap(t => t.relations ?? [])].map(key))
    const targets = new Map<string, { table: DatasourceSchema["tables"][number]; field: string }[]>()
    for (const table of schema.tables) {
        const pk = table.columns.filter(c => c.primaryKeyPosition)
        if (table.kind !== "table" || pk.length !== 1 || !eligible(table.name, pk[0]!.name)) continue
        const stem = normalize(table.name).replace(/s$/, "")
        const name = normalize(pk[0]!.name)
        const expected = name.startsWith(stem) ? name : stem + name
        const list = targets.get(expected) ?? []
        list.push({ table, field: pk[0]!.name })
        targets.set(expected, list)
    }
    const suggestions: SuggestedRelation[] = []
    for (const from of schema.tables) {
        if (from.kind !== "table") continue
        for (const field of from.columns) {
            const matches = targets.get(normalize(field.name))
            if (!matches || matches.length !== 1 || !eligible(from.name, field.name)) continue
            const { table: to, field: target } = matches[0]!
            const mapping = { fromTable: from.name, toTable: to.name, mappings: [{ from: field.name, to: target }] }
            if (from !== to && !existing.has(key(mapping)) && supportsLookup(from, to, mapping, engine)) suggestions.push(mapping)
            if (suggestions.length >= 100) return suggestions
        }
    }
    return suggestions
}

export function relationCheck(schema: DatasourceSchema, input: SuggestedRelation, source: Datasource): CompiledQuery {
    const { engine } = source
    const pair = input.mappings[0]!
    if (engine === "file" || input.fromTable === input.toTable || schema.warnings.length) restricted()
    const { target: from } = requireAnalysis(schema, input.fromTable, pair.from, engine)
    const { target: to } = requireAnalysis(schema, input.toTable, pair.to, engine)
    if (from.kind !== "table" || to.kind !== "table" || !supportsLookup(from, to, input, engine)) restricted()
    const { quote, selectHint, qualifier } = sqlDialect(source)
    const sql = `SELECT${selectHint} COUNT(*) AS sampled, COUNT(s.k) AS present, COUNT(t.${quote(pair.to)}) AS matched
        FROM (SELECT ${quote(pair.from)} AS k FROM ${physicalTable(engine, qualifier, from)} LIMIT ${PROFILE_LIMIT}) s
        LEFT JOIN ${physicalTable(engine, qualifier, to)} t ON t.${quote(pair.to)}=s.k`
    return { sql, parameters: [] }
}
