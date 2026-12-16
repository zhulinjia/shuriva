import { categoricalName, sensitiveName } from "../../shared/source-sensitivity.js"
import type { FieldProfile } from "../../shared/schemas/source-insights.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import type { QueryRow } from "./contracts.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import { effectiveAccess, allowField, policyTable, restricted } from "./access-policy.js"

export function requireAnalysis(schema: DatasourceSchema, table: string, field: string, engine: DatasourceEngine) {
    const rule = policyTable(effectiveAccess(schema.preferences.access, schema.tables, engine), table)
    const target = schema.tables.find(t => t.name === table)
    const column = target?.columns.find(c => c.name === field)
    if (!rule?.profile || !column || !target || sensitiveName(field) ||
        (target.kind !== "table" && !(target.kind === "view" && rule.read === true))) restricted()
    allowField(rule, field, "filter")
    allowField(rule, field, "aggregate")
    return { target, column }
}

export function summarizeField(rows: QueryRow[], field: string, numeric: boolean): FieldProfile {
    const values = rows.map(row => row[field]).filter(v => v != null)
    const distinct = new Set(values)
    const sensitive = values.some(v => typeof v === "number" ? /^\d{10,19}$/.test(String(Math.abs(v))) : typeof v === "string" &&
        (/@|\d{7}|(?:\d{1,3}\.){3}\d{1,3}|[a-f\d]{16}|\+?\d[\d ()-]{8,}\d|https?:|bearer\s|[A-Za-z0-9_-]{24}/i.test(v)))
    const candidates: string[] = []
    if (!sensitive && categoricalName(field) && distinct.size <= 12 && values.length > distinct.size &&
        [...distinct].every(v => /^[\p{L}\d _-]{1,32}$/u.test(String(v)) && String(v).trim())) {
        const counts = new Map<string, number>()
        for (const value of values) counts.set(String(value), (counts.get(String(value)) ?? 0) + 1)
        for (const [value, count] of counts) if (count > 1) candidates.push(value)
    }
    const stats: FieldProfile = {
        sampled: rows.length, nulls: rows.length - values.length, distinct: distinct.size, sensitive, candidates,
    }
    if (!sensitive && numeric && values.length && values.every(v => typeof v === "number" || typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v))) {
        const numbers = values.map(Number)
        if (numbers.every(n => Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER)) {
            stats.min = Math.min(...numbers)
            stats.max = Math.max(...numbers)
        }
    }
    return stats
}
