import { compatibleScale } from "../../../shared/schemas/workspace-blocks/table-format.js"
import { isDeepStrictEqual } from "node:util"
import type { WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import { isStructureOperation, type StructureOperation, type WorkspaceOperation } from "./schemas/operations.js"
import { applyStructure } from "./structure.js"

export type EditTarget =
    | { type: "workspace.rename" }
    | { type: "component.rename"; componentId: string }
    | { type: "table.columns"; componentId: string; appendFields?: string[] }
    | { type: "query.addFilter"; queryId: string }
    | { type: "structure"; operations: StructureOperation[] }

/** Edits apply atomically to a private copy. Validate the resulting document before use. */
export function applyOperations(current: WorkspaceDocument, operations: WorkspaceOperation[]): WorkspaceDocument | undefined {
    if (operations.every(isStructureOperation)) return applyStructure(current, operations)
    const draft = structuredClone(current)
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
                if (draft.version !== 2) return
                const table = draft.components.find((item) => item.id === operation.componentId)
                if (table?.type !== "table") return
                if (operation.appendFields) {
                    const query = draft.queries.find((item) => item.id === table.queryId)
                    if (!query || table.rowsFrom || query.distinct || query.lookup || query.groupBy || query.aggregates ||
                        query.timeBucket || query.having || draft.actions?.some((action) => action.trigger.componentId === table.id) ||
                        draft.components.some((item) => item !== table && item.type !== "placeholder" &&
                            (item.queryId === table.queryId || (item.type === "table" && item.rowsFrom?.componentId === table.id) ||
                                (item.type === "detail" && item.rowFrom?.componentId === table.id)))) return
                    for (const field of operation.appendFields) {
                        if (query.fields.includes(field) || !operation.columns.some((column) => column.field === field)) return
                        query.fields.push(field)
                    }
                }
                const columns = new Map(table.columns?.map((column) => [column.field, column]))
                for (const patch of operation.columns) {
                    const merged = { ...columns.get(patch.field), ...patch }
                    if (patch.format && !patch.scale && !compatibleScale(merged)) delete merged.scale
                    if (!compatibleScale(merged)) return
                    columns.set(patch.field, merged)
                }
                table.columns = [...columns.values()]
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
            operations = [{ ...target, columns: table.columns }]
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
