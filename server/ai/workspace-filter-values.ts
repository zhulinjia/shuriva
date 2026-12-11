import { randomUUID } from "node:crypto"
import type { WorkspaceDocument, WorkspaceQuery } from "../../src/shared/workspace-schema.js"

type Value = WorkspaceQuery["filters"][number]["value"]
type ProtectedValue = { binding: string; value: Value }
const PREFIX = "__SHURIVA_FILTER_"

// Query filters, card-only filters and control defaults have distinct token namespaces.
function mapValues(document: WorkspaceDocument, convert: (value: Value, binding: string) => Value): WorkspaceDocument {
    const queryMap = new Map(document.queries.map((query) => [query.id, query]))
    const binding = (query: WorkspaceQuery, ...parts: string[]) => JSON.stringify([query.id, query.datasourceId, query.table, ...parts])
    const queries = document.queries.map((query) => ({
        ...query,
        filters: query.filters.map((filter) => ({
            ...filter,
            value: convert(filter.value, binding(query, "query", filter.field, filter.operator)),
        })),
    }))
    if (document.version === 1) return { ...document, queries }
    const components = document.components.map((component) => {
        if (component.type === "count" && component.filters) {
            const query = queryMap.get(component.queryId)
            if (!query) throw new Error("Unknown count binding")
            return {
                ...component,
                filters: component.filters.map((filter) => ({
                    ...filter,
                    value: convert(filter.value, binding(query, "count", component.id, filter.field, filter.operator)),
                })),
            }
        }
        if (component.type !== "table" || !component.controls) return component
        const query = queryMap.get(component.queryId)
        if (!query) throw new Error("Unknown table binding")
        const controls = component.controls.map((control) => {
            if (control.defaultValue === undefined) return control
            const value = convert(control.defaultValue, binding(query, "control", component.id, control.id, control.field, control.operator))
            if (typeof value !== "string") throw new Error("Invalid protected default")
            return { ...control, defaultValue: value }
        })
        return { ...component, controls }
    })
    return { ...document, queries, components }
}

export function redactFilters(document: WorkspaceDocument | undefined) {
    const values = new Map<string, ProtectedValue>()
    if (!document) return { current: null, values }
    const prefix = PREFIX + randomUUID() + "_"
    const current = mapValues(document, (value, binding) => {
        const token = prefix + values.size + "__"
        values.set(token, { binding, value })
        return token
    })
    return { current, values }
}

export function restoreFilters(document: WorkspaceDocument, values: Map<string, ProtectedValue>): WorkspaceDocument {
    if (JSON.stringify(mapValues(document, () => "")).includes(PREFIX)) throw new Error("Misplaced protected value")
    const used = new Set<string>()
    return mapValues(document, (value, binding) => {
        if (typeof value !== "string" || !value.includes(PREFIX)) return value
        const original = values.get(value)
        if (!original || original.binding !== binding || used.has(value)) throw new Error("Invalid protected value")
        used.add(value)
        return original.value
    })
}
