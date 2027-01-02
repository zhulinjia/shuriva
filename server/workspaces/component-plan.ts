import type { WorkspaceDocument, WorkspaceQuery, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import { ownedBlocks } from "../../shared/workspace-subviews.js"
import type { ReadOptions } from "../datasources/query-read.js"
import { getFixedRowFilters, getWorkspaceComponentBinding, type ComponentBinding } from "./component-binding.js"

export function consumesFirstRow(component: ComponentBinding["component"]) {
    return (component.type === "metric" || component.type === "detail") &&
        !component.transforms?.some(t => t.scope === "page")
}

// The static part of a component read must be identical during proposal, save and execution.
// Selection keys, chart points and interactive controls are bound only when the user supplies them.
export function componentRead(document: WorkspaceDocument, binding: ComponentBinding, chartParams?: WorkspaceRuntimeParams["chart"]) {
    const { component, query, row, period, scopeOwner } = binding
    const options: ReadOptions = {}
    if (query.api) {
        const owner = component.subview?.ownerId ?? component.id
        const details = ownedBlocks(document, owner)
        if (details.length) {
            // The same projection in catalog order is used for the owner and all its private tables.
            options.snapshotQueries = [owner, ...details.map(detail => detail.id)].map(id =>
                id === component.id ? query : getWorkspaceComponentBinding(document, id).query)
        }
    }
    if (period) options.period = period
    if (scopeOwner) options.scopeOwner = scopeOwner
    if (component.type === "chart") {
        const time = component.time
        const requested = chartParams ?? (time && query.timeAxis ? { range: time.range, unit: time.unit ?? (time.range ? undefined : "day") } : undefined)
        if (requested) options.chart = requested
    }
    // A scalar display consumes one output row. SQL still groups and orders
    // the complete input, and a page transform keeps its declared window.
    const firstOnly = consumesFirstRow(component)
    return {
        query: row ? { ...query, filters: getFixedRowFilters(query, row), limit: 1, offset: 0 } :
            firstOnly ? { ...query, limit: 1 } : query,
        resultMode: component.type === "count" ? "count" as const : "rows" as const,
        options,
    }
}

export function componentPreflights(document: WorkspaceDocument, query: WorkspaceQuery) {
    const unique = new Map<string, ReturnType<typeof componentRead>>()
    for (const component of document.components) {
        if (component.type === "placeholder" || component.queryId !== query.id) continue
        const plan = componentRead(document, getWorkspaceComponentBinding(document, component.id))
        unique.set(JSON.stringify(plan), plan)
    }
    return unique.values()
}
