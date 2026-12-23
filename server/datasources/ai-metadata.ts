import { snapshot, tableFingerprint } from "./catalog-diff.js"
import { datasourceFieldType } from "./field-capabilities.js"
import { aiFieldSelection } from "../../shared/datasource-metadata.js"
import type { DatasourcePreferences, DatasourceTable, DatasourceSchema, SchemaRead } from "../../shared/schemas/datasource-metadata.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import { getQueryRelations } from "./query-relations.js"
import type { RuleSummary } from "../../shared/schemas/source-semantics.js"
import { currentRules } from "./semantics.js"
import { availableMetrics } from "./business-metric.js"
import { effectiveAccess } from "./access-policy.js"
import { canAggregate, canRead, fieldPolicy, hasAccessPolicy } from "../../shared/schemas/source-access.js"

/** Do not retain hidden key names in generation state or mistake a partial key for no key. */
export function completeKeyTables(physical: readonly DatasourceTable[], visible: readonly DatasourceTable[]) {
    const keySizes = new Map(physical.map(({ name, columns }) => [name, columns.filter((c) => c.primaryKeyPosition).length]))
    return visible.filter(({ name, columns }) => columns.filter((c) => c.primaryKeyPosition).length === keySizes.get(name))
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
            return values && column.capabilities?.filter !== false && column.capabilities?.read !== false &&
                !column.capabilities?.masked ? { ...column, enumValues: values } : column
        }) }
    })
}

/** Server-only validation state, separate from the model's projected tables. */
export function aiTableGuards(physical: readonly DatasourceTable[], visible: readonly DatasourceTable[]) {
    const names = new Set(visible.map(table => table.name))
    const tables = physical.filter(table => names.has(table.name))
    return {
        reservedLookupNames: new Map(tables.map(table => [table.name, new Set(table.columns.map(c => c.name.toLowerCase()))])),
        ruleTargets: new Map(tables.map(table => [table.name, tableFingerprint(table)])),
    }
}

function ruleDirectory(schema: SchemaRead, preferences: DatasourcePreferences, engine: DatasourceEngine) {
    const rules = [
        ...currentRules({ ...schema, preferences }).filter(rule => !rule.metric),
        ...availableMetrics(schema, preferences, engine),
    ]
    return (table: string, field?: string, aggregateOnly = false): RuleSummary[] => {
        return rules.filter(r => r.table === table && r.field === field && (!aggregateOnly || r.metric))
            .map(({ label, description, field, unit, dictionary, id, metric, aliases, timeZone }) => {
                const terms = aggregateOnly ? {} : { aliases, timeZone }
                if (!metric) return { label, description, field, unit, dictionary, ...terms }
                return { label, field, unit, ...terms, description: aggregateOnly ? "" : description,
                    metric: { metricId: id, fn: metric.fn, timeField: metric.timeField } }
            })
    }
}

export function describeRules(items: RuleSummary[], note?: string | null) {
    if (!items.length) return note || undefined
    return [...items.map(r => [r.label, r.aliases?.join("、"), r.unit && "单位 " + r.unit,
        r.timeZone && "业务时区 " + r.timeZone, r.description,
        r.dictionary?.map(entry => entry.value + "=" + entry.label).join("、")].filter(Boolean).join(" ")), note]
        .filter(Boolean).join("。").slice(0, 1500)
}

/** Limit the model context on the server, including relation endpoints and their fields. */
export function buildAiMetadata(
    schema: SchemaRead,
    preferences: DatasourcePreferences,
    engine: DatasourceEngine,
    datasourceId: string,
) {
    const access = effectiveAccess(preferences.access, schema.tables, engine)
    const meaning = ruleDirectory(schema, preferences, engine)
    const selected = aiFieldSelection(preferences.aiScope)
    const notes = new Map(preferences.tables.map((table) => [table.name, table]))
    const tables = schema.tables.flatMap((table) => {
        const policy = access?.tables.find(t => t.name === table.name)
        if (!canRead(policy) || policy?.ai === false) return []
        const note = notes.get(table.name)
        const columnNotes = new Map(note?.columns.map((column) => [column.name, column]) ?? [])
        if (hasAccessPolicy(preferences.access) && table.kind !== "table" && !(table.kind === "view" && policy?.read === true)) return []
        const visible = table.columns
            .filter(column => {
                const field = fieldPolicy(policy, column.name)
                return selected(table.name, column.name) && field?.ai !== false &&
                    (canRead(policy, field) || canAggregate(policy, field))
            })
        const hasCompleteKey = table.columns.every(c => !c.primaryKeyPosition || visible.includes(c))
        const columns = visible.map((column) => {
                const field = fieldPolicy(policy, column.name)
                const businessRules = field?.mask ? [] : meaning(table.name, column.name, !canRead(policy, field))
                const annotation = !table.api ? columnNotes.get(column.name) : undefined
                const label = table.api ? column.description : annotation?.description || column.comment
                const description = field?.mask || !canRead(policy, field) ? undefined : label
                const unverified = description && annotation?.description && annotation.origin !== "user"
                return {
                    name: column.name,
                    type: column.type,
                    ...(column.unsigned && { unsigned: column.unsigned }),
                    ...(column.precision != null && { precision: column.precision }),
                    ...(column.scale != null && { scale: column.scale }),
                    ...(column.maxLength && { maxLength: column.maxLength }),
                    ...(businessRules.length ? { businessRules } : {}),
                    ...(field?.defaultVisible === false ? { defaultVisible: false } : {}),
                    ...(field && { capabilities: {
                        read: canRead(policy, field), masked: !!field.mask,
                        filter: canRead(policy, field) && field.filter !== false && !field.mask,
                        sort: canRead(policy, field) && field.sort !== false && !field.mask,
                        aggregate: canAggregate(policy, field),
                    } }),
                    ...(column.nullable === undefined ? {} : { nullable: column.nullable }),
                    ...(hasCompleteKey && column.primaryKeyPosition ? { primaryKeyPosition: column.primaryKeyPosition } : {}),
                    ...(unverified ? { description: "未核实说明 " + description, unverifiedDescription: true as const }
                        : description ? { description } : {}),
                }
            })
        if (!columns.length) return []
        const businessRules = meaning(table.name)
        const hint = note?.description && note.origin !== "user" ? "未核实说明 " + note.description : note?.description
        const description = describeRules(businessRules, table.api ? table.description : hint || table.comment)
        const api = table.api && {
            ...table.api,
            sort: table.api.sort.filter(key => columns.some(c => c.name === key)),
            identity: columns.some(c => c.name === table.api?.identity) ? table.api.identity : undefined,
        }
        return [{ name: table.name, kind: table.kind, ...(api ? { api } : {}),
            ...(businessRules.length ? { businessRules } : {}), ...(description ? { description } : {}), columns }]
    })
    const allowedTables = new Map(tables.map((table) => [table.name,
        new Set(table.columns.filter(c => c.capabilities?.filter !== false).map(column => column.name))]))
    const relations = getQueryRelations(schema.tables, preferences.relations, engine, datasourceId)
        .filter(({ fromTable, toTable, mappings }) => {
            const from = allowedTables.get(fromTable)
            const to = allowedTables.get(toTable)
            return from && to && mappings.every((mapping) => mapping.to !== null && from.has(mapping.from) && to.has(mapping.to))
        })
    return { tables: tables satisfies DatasourceTable[], relations }
}

export function missingDescriptions(schema: DatasourceSchema, id: string, engine: DatasourceEngine, limit: number, tableName?: string) {
    const allowed = buildAiMetadata(schema, schema.preferences, engine, id)
    const targets: { index: number; table: string; field?: string; type?: string }[] = []
    let eligible = false
    let total = 0
    function add(table: string, field?: string, type?: string) {
        total++
        if (total <= limit) targets.push({ index: total, table, ...(field !== undefined ? { field, type } : {}) })
    }
    const originals = new Map(schema.tables.map(table => [table.name, table]))
    const notes = new Map(schema.preferences.tables.map(table => [table.name, table]))
    for (const table of allowed.tables) {
        if (tableName !== undefined && table.name !== tableName) continue
        const columns = table.columns.filter(column => column.capabilities?.read !== false && !column.capabilities?.masked)
        if (!columns.length) continue
        eligible = true
        const note = notes.get(table.name)
        const original = originals.get(table.name)!
        if (!note?.description.trim() && !original.commentOmitted && !original.comment?.trim()) add(table.name)
        const documented = new Set(original.columns.filter(item => item.commentOmitted || item.comment?.trim()).map(item => item.name))
        for (const item of note?.columns ?? []) if (item.description.trim()) documented.add(item.name)
        for (const column of columns) {
            if (documented.has(column.name)) continue
            // Native type strings can contain literal enum values. Only send our normalized type.
            add(table.name, column.name, datasourceFieldType(column.type, engine) ?? "other")
        }
    }
    return { targets, total, eligible, structure: snapshot(schema).version }
}
