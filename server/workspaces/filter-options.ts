import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { SourceAccess } from "../../shared/schemas/source-access.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { FilterOption } from "../../shared/schemas/workspace-results.js"
import { allowField, canUseOutput, policyTable } from "../datasources/access-policy.js"
import { controlField } from "../datasources/field-capabilities.js"
import type { resolveQueryTable } from "../datasources/query-binding.js"
import type { ComponentBinding } from "./component-binding.js"

type Projection = ReturnType<typeof resolveQueryTable>

// A pre-projection input can be shadowed by an unrelated output with the same name.
// Multiple aliases are ambiguous because each may have its own display settings.
function uniqueOutput(query: WorkspaceQuery, projection: Projection, field: string, access: SourceAccess) {
    allowField(policyTable(access, query.table), field)
    const matches = query.fields.filter(name => {
        const origin = projection.dataset?.origins.get(name)
        return origin?.table === query.table && origin.field === field
    })
    const [output] = matches
    if (matches.length === 1 && output && canUseOutput(access, query, output, projection)) return output
}

export function tableFilterOptions({ component, controls, query }: ComponentBinding, projection: Projection,
    access: SourceAccess, engine: DatasourceEngine) {
    if (component.type !== "table" || query.api) return []
    const hints = new Map<string, FilterOption>()
    for (const { name, type } of projection.outputTable.columns) {
        if (!canUseOutput(access, query, name, projection)) continue
        const capability = controlField(type, engine)
        if (capability?.valueType === "date") hints.set(name, { field: name, date: true })
        if (capability?.kind === "uuid" || capability?.kind === "enum") hints.set(name, { field: name, equalityOnly: true })
    }
    for (const { field, operator } of controls ?? []) {
        if (operator !== "eq") continue
        const input = query.inputs?.includes(field)
        const outputField = input ? uniqueOutput(query, projection, field, access) : undefined
        if (!input) {
            const origin = projection.dataset?.origins.get(field)
            if (!origin || !canUseOutput(access, query, field, projection)) continue
            allowField(policyTable(access, origin.table), origin.field)
        }
        const local = component.controls?.some(c => c.operator === "eq" && c.field === field)
        const values = local ? projection.inputTable.columns.find(c => c.name === field)?.enumValues : undefined
        if (!values && !outputField) continue
        const hint = hints.get(field) ?? { field }
        if (outputField) hint.outputField = outputField
        if (values) {
            hint.values = values
            // Advanced filters operate on outputs. Don't restrict a shadowing output.
            if (!input || outputField === field || !query.fields.includes(field)) hint.equalityOnly = true
        }
        hints.set(field, hint)
    }
    return Array.from(hints.values())
}
