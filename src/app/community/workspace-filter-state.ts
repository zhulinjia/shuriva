import type { WorkspaceControl, WorkspaceDocument, WorkspaceRuntimeParams } from "@/shared/workspace-schema"

export function defaultControlValues(controls: readonly WorkspaceControl[]): NonNullable<WorkspaceRuntimeParams["controls"]> {
    const defaults: [string, string][] = []
    for (const control of controls) {
        if (control.defaultValue !== undefined) defaults.push([control.id, control.defaultValue])
    }
    return Object.fromEntries(defaults)
}

type SharedFilterGroup = { title: string; controls: WorkspaceControl[] }

// A card's title, display and private filters do not change the table's current view.
export function workspaceInteractionKey(document: WorkspaceDocument) {
    return JSON.stringify([
        document.version,
        document.queries,
        document.components.map((component) => [
            component.id,
            component.type,
            "queryId" in component && component.queryId,
            "controls" in component && component.controls,
            "rowFrom" in component && component.rowFrom,
            "filtersFrom" in component && component.filtersFrom,
        ]),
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
