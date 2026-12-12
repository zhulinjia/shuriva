import type { WorkspaceControl, WorkspaceDocument, WorkspaceRuntimeParams } from "@shared/schemas/workspace"

export function defaultControlValues(controls: readonly WorkspaceControl[]): NonNullable<WorkspaceRuntimeParams["controls"]> {
    const defaults: [string, string][] = []
    for (const control of controls) {
        if (control.defaultValue !== undefined) defaults.push([control.id, control.defaultValue])
    }
    return Object.fromEntries(defaults)
}

type Controls = NonNullable<WorkspaceRuntimeParams["controls"]>

// The form emits controls in declaration order, including the bounds of each range.
export function retainControlValues(current: Controls, next: Controls) {
    return current === next || JSON.stringify(current) === JSON.stringify(next) ? current : next
}

type SharedFilterGroup = { title: string; controls: WorkspaceControl[] }

// State is tied to the table and its effective controls, independently of its siblings.
export function tableInteractionKey(document: WorkspaceDocument, tableId: string, shared: readonly WorkspaceControl[]) {
    const component = document.components.find((item) => item.id === tableId)
    if (component?.type !== "table") return tableId
    const query = document.queries.find((item) => item.id === component.queryId)
    return JSON.stringify([document.version, tableId, query, "controls" in component ? component.controls : null, shared.map((item) => item.id)])
}

// Only bindings that can change this component's rows belong to its query identity.
export function componentReadKey(document: WorkspaceDocument, id: string) {
    const component = document.components.find((item) => item.id === id)
    if (!component || component.type === "placeholder") return ""
    const query = document.queries.find((item) => item.id === component.queryId)
    const linked = component.type === "count" ? component.filtersFrom?.tableId
        : component.type === "detail" && "rowFrom" in component ? component.rowFrom?.componentId : undefined
    const table = linked && document.version === 2 ? document.components.find((item) => item.id === linked && item.type === "table") : undefined
    const tableQuery = component.type === "detail" && table?.type === "table" ? document.queries.find((item) => item.id === table.queryId) : undefined
    const controls = component.type === "count" && table?.type === "table"
        ? table.controls?.filter((control) => component.filtersFrom?.controlIds.includes(control.id)) : undefined
    return JSON.stringify([
        document.version, component.type, query,
        "controls" in component ? component.controls : undefined,
        component.type === "count" ? [component.filters, component.filtersFrom, component.display?.type] : undefined,
        "rowFrom" in component ? component.rowFrom : undefined,
        tableQuery, controls,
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
