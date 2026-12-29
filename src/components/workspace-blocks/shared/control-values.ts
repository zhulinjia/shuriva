import type { WorkspaceControl, WorkspaceDocument, WorkspaceQuery, WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { FilterOption, WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { cellContent, decisionAt, type DisplayPage } from "../table/cells/display-page.js"

type Table = Extract<WorkspaceDocument["components"][number], { type: "table" }>
export type Labels = ReadonlyMap<string, string>
export type ControlLabels = ReadonlyMap<string, Labels>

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

// A value may have several row-dependent outputs. Never substitute one of them at random
// or put a protected raw value back into a label when a display is unavailable.
export function fieldLabels(field: string, rows: readonly WorkspaceQueryRow[], decisions: DisplayPage): Labels | undefined {
    if (!decisions.has(field)) return
    const labels = new Map<string, string>()
    for (const [index, row] of rows.entries()) {
        const raw = row[field]
        if (raw == null || typeof raw === "object" || raw === "") continue
        const code = String(raw)
        const decision = cellContent(row, { field }, decisionAt(decisions, field, index))
        const label = decision.kind === "text" ? decision.value : decision.message ?? "显示不可用"
        labels.set(code, labels.has(code) && labels.get(code) !== label ? "显示不一致" : label)
    }
    return labels
}

export function filterLabel(labels: Labels | undefined, value: unknown) {
    const code = String(value ?? "")
    return labels && code ? labels.get(code) ?? "当前页无对应显示" : code
}

export function tableControlLabels(controls: Table["controls"], query: WorkspaceQuery, options: readonly FilterOption[] | undefined,
    rows: readonly WorkspaceQueryRow[], decisions: DisplayPage) {
    const result = new Map<string, Labels>()
    for (const { id, field, operator } of controls ?? []) {
        if (operator !== "eq") continue
        // Only server-verified output aliases can associate an input with a displayed column.
        const output = query.inputs?.includes(field) ? options?.find(o => o.field === field)?.outputField : field
        if (!output || !query.fields.includes(output)) continue
        const labels = fieldLabels(output, rows, decisions)
        if (labels) result.set(id, labels)
    }
    return result
}

export function pageControlLabels(document: WorkspaceDocument, hidden: ReadonlySet<string> | undefined,
    outputs: ReadonlyMap<string, ControlLabels>) {
    const result = new Map<string, Map<string, string>>()
    for (const component of document.components) {
        if (component.type !== "table" || hidden?.has(component.id)) continue
        for (const [id, values] of outputs.get(component.id) ?? []) {
            const labels = result.get(id) ?? new Map<string, string>()
            for (const [key, label] of values) {
                labels.set(key, labels.has(key) && labels.get(key) !== label ? "显示不一致" : label)
            }
            result.set(id, labels)
        }
    }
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
