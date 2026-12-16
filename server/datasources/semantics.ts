import type { DatasourceSchema, SchemaRead } from "../../shared/schemas/datasource-metadata.js"
import type { BusinessRule } from "../../shared/schemas/source-semantics.js"
import { ServiceError } from "../errors.js"
import { tableFingerprint } from "./catalog-diff.js"

function validator(schema: SchemaRead) {
    const tables = new Map(schema.tables.map(t => [t.name, t]))
    const hashes = new Map<string, string>()
    return (rule: BusinessRule) => {
        const table = tables.get(rule.table)
        if (!table || schema.warnings.length || (rule.field && !table.columns.some(c => c.name === rule.field))) return false
        if (!hashes.has(table.name)) hashes.set(table.name, tableFingerprint(table))
        return hashes.get(table.name) === rule.fingerprint
    }
}

export function currentRules(schema: SchemaRead & { preferences: Pick<DatasourceSchema["preferences"], "semantics"> }) {
    const valid = validator(schema)
    return schema.preferences.semantics?.filter(rule => rule.status === "confirmed" && valid(rule)) ?? []
}

export function validateRules(schema: DatasourceSchema, rules: BusinessRule[]) {
    const valid = validator(schema)
    const prior = new Map(schema.preferences.semantics?.map(r => [r.id, JSON.stringify(r)]))
    for (const rule of rules) {
        if (prior.get(rule.id) !== JSON.stringify(rule) && !valid(rule))
            throw new ServiceError("conflict", "业务规则引用的结构已改变或不完整，请核对表和字段后重新确认。")
    }
}
