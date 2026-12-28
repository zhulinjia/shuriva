import type { WorkspaceControl, WorkspaceDocument, WorkspaceQuery, WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { FilterOption } from "@shared/schemas/workspace-results"

type Table = Extract<WorkspaceDocument["components"][number], { type: "table" }>
type Dictionaries = Map<string, Map<string, string>>

// Advanced filters target output aliases. Enum choices belong to the input control
// and may only follow it to an output when the server has verified that projection.
export function outputFilterOptions(query: WorkspaceQuery, options?: readonly FilterOption[]) {
    const hints = new Map<string, FilterOption>()
    for (const option of options ?? []) {
        const { field, date, equalityOnly } = option
        if (query.fields.includes(field)) hints.set(field, query.inputs?.includes(field) ? { field, date, equalityOnly } : option)
    }
    for (const { outputField, values } of options ?? []) {
        if (values && outputField && query.fields.includes(outputField)) {
            hints.set(outputField, { ...hints.get(outputField), field: outputField, values, equalityOnly: true })
        }
    }
    return hints
}

// Receivers of a page control share its id, but can bind it to different output fields.
// Keep the raw code when two receivers give that code different labels.
function collectDictionaries(result: Dictionaries, table: Table, query: WorkspaceQuery, controls?: WorkspaceControl[],
    options?: readonly FilterOption[], ambiguous?: Set<string>) {
    for (const { id, field, operator } of controls ?? []) {
        if (operator !== "eq") continue
        const output = query.inputs?.includes(field) ? options?.find(o => o.field === field)?.outputField : field
        if (!output || !query.fields.includes(output)) {
            ambiguous?.add(id)
            continue
        }
        const dictionary = table.columns?.find(column => column.field === output)?.dictionary
        if (!dictionary?.length) continue
        const labels = result.get(id) ?? new Map<string, string>()
        for (const { value, label } of dictionary) {
            const code = String(value)
            if (!code) continue
            labels.set(code, labels.has(code) && labels.get(code) !== label ? code : label)
        }
        result.set(id, labels)
    }
}

export function tableControlDictionaries(table: Table, query: WorkspaceQuery, options?: readonly FilterOption[]) {
    const result: Dictionaries = new Map()
    collectDictionaries(result, table, query, table.controls, options)
    return result
}

export function pageControlDictionaries(document: WorkspaceDocument, hidden?: ReadonlySet<string>,
    options?: ReadonlyMap<string, readonly FilterOption[]>) {
    const result: Dictionaries = new Map()
    const ambiguous = new Set<string>()
    for (const component of document.components) {
        if (component.type !== "table" || !component.pageFilters || hidden?.has(component.id)) continue
        const query = document.queries.find(q => q.id === component.queryId)
        if (query) collectDictionaries(result, component, query, component.pageFilters, options?.get(component.id), ambiguous)
    }
    for (const id of ambiguous) result.delete(id)
    return result
}

export function defaultControlValues(controls: readonly WorkspaceControl[]): NonNullable<WorkspaceRuntimeParams["controls"]> {
    const defaults: [string, string][] = []
    for (const control of controls) {
        if (control.defaultValue !== undefined) defaults.push([control.id, control.defaultValue])
    }
    return Object.fromEntries(defaults)
}

export type Controls = NonNullable<WorkspaceRuntimeParams["controls"]>

// The form emits controls in declaration order, including the bounds of each range.
export function retainControlValues(current: Controls, next: Controls) {
    return current === next || JSON.stringify(current) === JSON.stringify(next) ? current : next
}
