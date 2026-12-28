import type { WorkspaceDocument, WorkspaceQuery, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import type { ReadOptions } from "../datasources/query-read.js"
import { getFixedRowFilters, getWorkspaceComponentBinding, type ComponentBinding } from "./component-binding.js"

// The static part of a component read must be identical during proposal, save and execution.
// Selection keys, chart points and interactive controls are bound only when the user supplies them.
export function componentRead(binding: ComponentBinding, chartParams?: WorkspaceRuntimeParams["chart"]) {
    const { component, query, row, period, scopeOwner } = binding
    const options: ReadOptions = {}
    if (period) options.period = period
    if (scopeOwner) options.scopeOwner = scopeOwner
    if (component.type === "chart") {
        const time = component.time
        const requested = chartParams ?? (time && query.timeAxis ? { range: time.range, unit: time.unit ?? (time.range ? undefined : "day") } : undefined)
        if (requested) options.chart = component.transforms?.length && requested.range && !requested.unit
            ? { range: requested.range, unit: "day", anchor: requested.anchor } : requested
    }
    return {
        query: row ? { ...query, filters: getFixedRowFilters(query, row), limit: 1, offset: 0 } : query,
        resultMode: component.type === "count" ? "count" as const : "rows" as const,
        options,
    }
}

export function componentPreflights(document: WorkspaceDocument, query: WorkspaceQuery) {
    const unique = new Map<string, ReturnType<typeof componentRead>>()
    for (const component of document.components) {
        if (component.type === "placeholder" || component.queryId !== query.id) continue
        const plan = componentRead(getWorkspaceComponentBinding(document, component.id))
        unique.set(JSON.stringify(plan), plan)
    }
    return unique.values()
}
