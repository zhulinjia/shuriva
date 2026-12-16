import { supportsEdit } from "../../../shared/schemas/workspace-blocks/capabilities.js"
import { isDeepStrictEqual } from "node:util"
import type { WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import { isStructureOperation, type StructureOperation, type WorkspaceOperation } from "./schemas/operations.js"
import { applyStructure, patchTableColumns } from "./structure.js"

export type EditTarget =
    | { type: "workspace.rename" }
    | { type: "component.rename"; componentId: string }
    | { type: "table.columns"; componentId: string; appendFields?: string[] }
    | { type: "query.addFilter"; queryId: string }
    | { type: "structure"; operations: StructureOperation[] }

// Split only the output projection. A count sharing table controls must stay on its
// owner's query. No client-supplied id or filter is used to construct the copy.
export function isolateAppendTarget(current: WorkspaceDocument, id: string): WorkspaceDocument {
    if (current.version !== 2) return current
    const table = current.components.find(c => c.id === id)
    if (table?.type !== "table" || !supportsEdit(table, "appendFields", current)) return current
    const query = current.queries.find(q => q.id === table.queryId)
    if (!query) return current
    const group = current.components.filter(c => c.type !== "placeholder" && c.queryId === query.id)
    const owned = new Set(group.filter(c => c.id === id || (c.type === "count" && c.filtersFrom?.tableId === id)).map(c => c.id))
    if (group.every(c => owned.has(c.id))) return current
    // Preserve a scripted table's binding. The final transform and action checks
    // still reject any split that would invalidate a protected sibling.
    const retainOwner = !!table.transforms?.length || !!table.columns?.some(column => column.displayPlan)
    let n = 1
    while (current.queries.some(q => q.id === "projection-" + n)) n++
    const copy = { ...structuredClone(query), id: "projection-" + n }
    return {
        ...current, queries: [...current.queries, copy],
        components: current.components.map(c => c.type !== "placeholder" && c.queryId === query.id && owned.has(c.id) !== retainOwner
            ? { ...c, queryId: copy.id } : c),
    }
}

/** Edits apply atomically to a private copy. Validate the resulting document before use. */
export function applyOperations(current: WorkspaceDocument, operations: WorkspaceOperation[]): WorkspaceDocument | undefined {
    const singleColumns = operations.length === 1 && operations[0]?.type === "table.columns"
    if (!singleColumns && operations.every(isStructureOperation)) return applyStructure(current, operations)
    const first = operations[0]
    const draft = structuredClone(singleColumns && first?.type === "table.columns" && first.appendFields
        ? isolateAppendTarget(current, first.componentId) : current)
    for (const operation of operations) {
        switch (operation.type) {
            case "workspace.rename":
                draft.title = operation.title
                break
            case "component.rename": {
                const component = draft.components.find((item) => item.id === operation.componentId)
                if (!component) return
                component.title = operation.title
                break
            }
            case "table.columns": {
                if (!singleColumns || draft.version !== 2) return
                const table = draft.components.find((item) => item.id === operation.componentId)
                if (table?.type !== "table") return
                if (operation.appendFields) {
                    const query = draft.queries.find((item) => item.id === table.queryId)
                    if (!query || !supportsEdit(table, "appendFields", draft)) return
                    for (const field of operation.appendFields) {
                        if (query.fields.includes(field) || !operation.columns.some((column) => column.field === field)) return
                        query.fields = [...query.fields, field]
                    }
                }
                const prior = table.columns ?? []
                if (!patchTableColumns(draft, table, operation.columns)) return
                const appended = operation.appendFields
                if (appended && !isDeepStrictEqual(prior, table.columns?.filter(c => !appended.includes(c.field)))) return
                break
            }
            case "query.addFilter": {
                const query = draft.queries.find((item) => item.id === operation.queryId)
                if (!query) return
                query.filters.push(operation.filter)
                break
            }
            default:
                return
        }
    }
    return draft
}

/** Full-document replies from older models must be reproducible with only the allowed edit. */
export function matchesEdit(current: WorkspaceDocument, draft: WorkspaceDocument, target: EditTarget): boolean {
    let operations: WorkspaceOperation[]
    switch (target.type) {
        case "structure":
            operations = target.operations
            break
        case "workspace.rename":
            operations = [{ ...target, title: draft.title }]
            break
        case "component.rename": {
            const component = draft.components.find((item) => item.id === target.componentId)
            if (!component) return false
            operations = [{ ...target, title: component.title }]
            break
        }
        case "table.columns": {
            if (draft.version !== 2) return false
            const table = draft.components.find((item) => item.id === target.componentId)
            if (table?.type !== "table" || !table.columns) return false
            // Private display plans may only come from the original column, never the reply.
            operations = [{ ...target, columns: table.columns.map(({ displayPlan: _plan, ...column }) => column) }]
            break
        }
        case "query.addFilter": {
            const before = current.queries.find((item) => item.id === target.queryId)
            const after = draft.queries.find((item) => item.id === target.queryId)
            if (!before || !after || after.filters.length <= before.filters.length) return false
            operations = after.filters.slice(before.filters.length).map((filter) => ({ ...target, filter }))
            break
        }
    }
    return isDeepStrictEqual(applyOperations(current, operations), draft)
}
