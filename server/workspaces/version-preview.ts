import type { WorkspaceControl, WorkspaceDocument, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import { versionLabel } from "./version-changes.js"
import { getWorkspaceComponentBinding } from "./runtime-validation.js"

// Give the renderer only the presentation copy. The server resolves every read against the original snapshot.
export function versionLayout(source: WorkspaceDocument) {
    const document = structuredClone(source)
    document.title = versionLabel(document.title)
    document.description = ""
    for (const component of document.components) {
        component.title = versionLabel(component.title)
        if (component.type === "placeholder") component.description = "此组件尚未接入。"
    }
    let hasDefaults = false
    const filterCounts = document.queries.map(({ id, filters }) => ({ id, count: filters.length }))
    for (const query of document.queries) {
        query.filters = []
        delete query.having
    }
    if (document.version === 2) {
        delete document.actions
        for (const component of document.components) {
            if (component.type === "count") delete component.filters
            if (component.type !== "table") continue
            delete component.views
            if (component.computed) {
                const hidden = new Set(component.computed.filter((item) => item.operation === "status").map((item) => item.field))
                component.computed = component.computed.filter((item) => !hidden.has(item.field))
                for (const item of component.computed) {
                    item.label = versionLabel(item.label)
                    if (item.operation === "concat") delete item.separator
                }
                if (component.columns) component.columns = component.columns.filter((column) => !hidden.has(column.field))
            }
            // Keep the document shape without giving the renderer a usable relation fingerprint.
            if (component.rowsFrom) component.rowsFrom.mappingFingerprint = "_".repeat(43)
            for (const column of component.columns ?? []) {
                if (column.label) column.label = versionLabel(column.label)
                if (column.group) column.group = versionLabel(column.group)
                delete column.hint
                // Historical conditions and lookup literals must not become a second source of record values.
                delete column.dictionary
                delete column.rules
            }
            if (component.columns) {
                component.columns = component.columns.filter((column) => Object.keys(column).some((key) => key !== "field"))
                if (!component.columns.length) delete component.columns
            }
            for (const control of component.controls ?? []) {
                control.label = versionLabel(control.label)
                if (control.defaultValue === undefined) continue
                hasDefaults = true
                delete control.defaultValue
            }
        }
    }
    return { document, hasDefaults, filterCounts }
}

function applyDefaults(controls: WorkspaceControl[] | undefined, values: WorkspaceRuntimeParams["controls"]) {
    const defaults = controls?.flatMap((item) => item.defaultValue === undefined ? [] : [[item.id, item.defaultValue] as const])
    return defaults?.length ? { ...Object.fromEntries(defaults), ...values } : values
}

export function versionParams(document: WorkspaceDocument, componentId: string, params: WorkspaceRuntimeParams = {}): WorkspaceRuntimeParams {
    const { controls, parent } = getWorkspaceComponentBinding(document, componentId)
    return {
        ...params,
        controls: applyDefaults(controls, params.controls),
        parent: params.parent && { ...params.parent, controls: applyDefaults(parent?.controls, params.parent.controls) },
    }
}
