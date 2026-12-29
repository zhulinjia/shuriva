import { actionOperations } from "../../shared/action-operations.js"
import { isDeepStrictEqual } from "node:util"
import type { ActionBinding, ActionReference } from "../../shared/schemas/action-binding.js"
import { hasRowIdentity, type WorkspaceDocument, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"
import type { StoredWorkspace } from "../../shared/schemas/workspace-response.js"

// Request-local diagnostics only. No receipt, token or business input may be attached.
export type ActionProgress = { workspaceId?: string; dispatched?: boolean }
export type ActionCaller = { session: string; assertCurrent(): void; progress?: ActionProgress }
type Document = Pick<WorkspaceDocument, "queries" | "components">

export function unavailable(): never {
    throw new ServiceError("forbidden", "当前无权执行此操作或核对结果。", "action_unavailable")
}

export function triggerQuery(document: Document, reference: ActionReference) {
    const table = document.components.find(({ id }) => id === reference.trigger.componentId)
    if (table?.type !== "table" || table.rowsFrom) unavailable()
    const query = document.queries.find(({ id }) => id === table.queryId)
    const operation = actionOperations[reference.operation]
    if (!operation || operation.version !== reference.version || operation.event !== reference.trigger.event) unavailable()
    if (!query?.sql || operation.event === "rowSubmit" && !hasRowIdentity(query)) unavailable()
    if (!operation.supportsPeriod && table.period) unavailable()
    return query
}

function controls(document: Document, action: ActionBinding) {
    const table = document.components.find(({ id }) => id === action.trigger.componentId)
    return table?.type === "table" ? table.controls : undefined
}

function sameTarget(previous: WorkspaceDocument | undefined, document: Document, action: ActionBinding, query: WorkspaceQuery) {
    if (!previous || !previous.actions?.some((item) => isDeepStrictEqual(item, action))) return false
    return isDeepStrictEqual(triggerQuery(previous, action), query) && isDeepStrictEqual(controls(previous, action), controls(document, action))
}

// Unchanged bindings stay readable when a grant is disabled. Changed triggers need new evidence.
export function changedActionBindings(document: WorkspaceDocument, previous?: WorkspaceDocument) {
    return (document.actions ?? []).flatMap((action) => {
        const query = triggerQuery(document, action)
        return sameTarget(previous, document, action, query) ? [] : [{ action, query }]
    })
}

export function withAvailableActions(saved: StoredWorkspace, authorize: (query: WorkspaceQuery, action: ActionBinding) => void) {
    const { document } = saved
    if (!document.actions?.length) return saved
    const enabledActionIds = document.actions.flatMap(action => {
        try {
            authorize(triggerQuery(document, action), action)
            return [action.id]
        } catch {
            return []
        }
    })
    return { ...saved, enabledActionIds }
}
