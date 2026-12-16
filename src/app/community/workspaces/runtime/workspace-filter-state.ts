import { subviewOf } from "@shared/workspace-subviews"
import { controlBinding } from "@shared/control-binding"
import { chartLinkOwner, type WorkspaceControl, type WorkspaceDocument } from "../../../../../shared/schemas/workspace.js"

type SharedFilterGroup = { title: string; controls: WorkspaceControl[] }

// State is tied to the table and its effective controls, independently of its siblings.
export function tableInteractionKey(document: WorkspaceDocument, tableId: string, shared: readonly WorkspaceControl[]) {
    const component = document.components.find((item) => item.id === tableId)
    if (component?.type !== "table") return tableId
    return JSON.stringify([tableId, interactionKey(document, tableId), shared.map((item) => item.id)])
}

// Retired chart links are still checked for legacy reads but cannot reset visible UI state.
export function interactionKey(document: WorkspaceDocument, id: string) {
    return componentReadKey(document, id, false)
}

// Only bindings that can change this component's rows belong to its query identity.
export function componentReadKey(document: WorkspaceDocument, id: string, legacy = true) {
    const component = document.components.find((item) => item.id === id)
    if (!component || component.type === "placeholder") return ""
    const query = document.queries.find((item) => item.id === component.queryId)
    const rowsFrom = "rowsFrom" in component ? component.rowsFrom : undefined
    const linked = component.type === "count" ? component.filtersFrom?.tableId
        : component.type === "detail" && "rowFrom" in component ? component.rowFrom?.componentId : rowsFrom?.componentId
    const table = linked && document.version === 2 ? document.components.find((item) => item.id === linked && item.type === "table") : undefined
    const tableQuery = component.type !== "count" && table?.type === "table" ? document.queries.find((item) => item.id === table.queryId) : undefined
    const controls = component.type === "count" && table?.type === "table"
        ? table.controls?.filter((control) => component.filtersFrom?.controlIds.includes(control.id))
        : rowsFrom && table?.type === "table" ? table.controls : undefined
    // A linked read also executes its source's fixed filters. A draft must not
    // reuse a saved result after either end of that relationship changes.
    const owner = chartLinkOwner(component)
    const incoming = legacy && document.components.flatMap((item) => item.type === "chart" && item.links?.includes(owner)
        ? [[item.id, item.xField, document.queries.find((q) => q.id === item.queryId), item.pageFilters?.map(controlBinding)]] : [])
    const view = subviewOf(component) ?? subviewOf(table)
    const source = view ? document.components.find(c => c.id === view.ownerId) : undefined
    return JSON.stringify([
        source && source.type !== "placeholder" ? [view, source, document.queries.find(q => q.id === source.queryId)] : undefined,
        document.version, component.type, query, incoming, "pageFilters" in component ? component.pageFilters : undefined,
        component.type === "chart" ? [legacy && component.links, component.xField, component.yField, component.chartType === "scatter",
            component.splitBy, component.series?.map((s) => s.field)] : undefined,
        "recordView" in component ? component.recordView : undefined,
        "controls" in component ? component.controls?.map(controlBinding) : undefined,
        component.type === "count" ? [component.filters, component.filtersFrom, component.display?.type] : undefined,
        "rowFrom" in component ? component.rowFrom : rowsFrom,
        tableQuery, controls?.map(controlBinding), table?.type === "table" ? table.pageFilters : undefined,
    ])
}

export function sharedFilterGroups(document: WorkspaceDocument) {
    const groups = new Map<string, SharedFilterGroup>()
    if (document.version === 1) return groups
    const sharedIds = new Map<string, Set<string>>()
    for (const component of document.components) {
        if (component.type !== "count" || !component.filtersFrom) continue
        const binding = component.filtersFrom
        const ids = sharedIds.get(binding.tableId) ?? new Set<string>()
        binding.controlIds.forEach((id) => ids.add(id))
        sharedIds.set(binding.tableId, ids)
    }

    for (const table of document.components) {
        const ids = sharedIds.get(table.id)
        if (table.type === "table" && ids && table.controls) {
            groups.set(table.id, { title: table.title, controls: table.controls.filter((control) => ids.has(control.id)) })
        }
    }
    return groups
}
