import type { FormInput } from "../../shared/schemas/database.js"
import type { StoredWorkspace } from "../../shared/schemas/workspace-response.js"
import { hasRowIdentity } from "../../shared/schemas/workspace.js"
import type { Mutation } from "../datasources/sql/mutation.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace-query.js"
import { unavailableWrite } from "../datasources/sql/write-plan.js"

// The browser supplies keys and values only. Rebuild the same proposal on preview and execution.
export function formMutation(input: FormInput, saved: StoredWorkspace): { mutation: Mutation; key: string; query: WorkspaceQuery } {
    const { document } = saved
    if (saved.id !== input.workspace.id || saved.revision !== input.workspace.revision) unavailableWrite()
    const component = document.components.find(c => c.id === input.componentId)
    if (component?.type !== "table" || !component.form || component.rowsFrom) unavailableWrite()
    const query = document.queries.find(q => q.id === component.queryId)
    const { keyField: key, operations, fields } = component.form
    const { operation, keys, values } = input
    if (!query || query.datasourceId !== input.datasourceId || !hasRowIdentity(query) ||
        !operations.includes(operation) || query.identity !== key) unavailableWrite()
    // Only a saved toolbar explicitly allows a multi-record update, even with a wider table grant.
    if (operation === "update" && component.form.updateEntry !== "toolbar" &&
        component.form.updateEntry !== "both" && keys.length !== 1) unavailableWrite()
    const columns = Object.keys(values)
    const inserting = operation === "insert"
    if (!inserting && component.period || inserting !== (keys.length === 0) || new Set(keys).size !== keys.length ||
        (operation === "delete") !== (columns.length === 0) ||
        columns.some(name => !query.fields.includes(name) || !fields.some(f => f.field === name) || !inserting && name === key)) {
        unavailableWrite()
    }
    for (const { field, required, input: kind } of fields) {
        const present = Object.hasOwn(values, field)
        const value = values[field]
        if (required && (present || inserting) && (value == null || String(value).trim() === "")) unavailableWrite()
        if (!present || value == null) continue
        if (kind === "number" ? typeof value !== "number" : kind === "boolean" ? typeof value !== "boolean" :
            typeof value !== "string" || kind === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(value)) unavailableWrite()
    }
    const conditions = inserting ? [] : [{ field: key, operator: "IN", values: keys }]
    return { key, query, mutation: { operation, table: query.table, columns, conditions,
        rows: operation === "delete" ? [] : [columns.map(field => values[field]!)] } }
}
