import { withOwnedViews } from "../../../shared/workspace-subviews.js"
import { periodTitle } from "../../../shared/calendar-days.js"
import { allowsPatch, supportsEdit } from "../../../shared/schemas/workspace-blocks/capabilities.js"
import { compatibleScale } from "../../../shared/schemas/workspace-blocks/table-format.js"
import { isDeepStrictEqual } from "node:util"
import type { WorkspaceDocument, WorkspaceTableColumn } from "../../../shared/schemas/workspace.js"
import { statisticFields } from "../../../shared/schemas/workspace-blocks/statistic-labels.js"
import { occupiesCell, orderVisibleComponents, setComponentWidth } from "../../../shared/workspace-layout.js"
import { patchChart } from "./chart-update.js"
import type { StructureOperation } from "./schemas/operations.js"

type Component = WorkspaceDocument["components"][number]

// Both operation shapes patch the same projected fields. Keep unmentioned private display plans and column settings.
export function patchTableColumns(draft: WorkspaceDocument, component: Component, patches: WorkspaceTableColumn[]) {
    if (component.type !== "table" || !supportsEdit(component, "columns", draft)) return false
    const query = draft.queries.find(item => item.id === component.queryId)
    if (!query) return false
    const columns = new Map(component.columns?.map(column => [column.field, column]))
    for (const patch of patches) {
        if (!query.fields.includes(patch.field)) return false
        const merged = { ...columns.get(patch.field), ...patch }
        if (patch.format && !patch.scale && !compatibleScale(merged)) delete merged.scale
        if (!compatibleScale(merged)) return false
        columns.set(patch.field, merged)
    }
    component.columns = [...columns.values()]
    return true
}

function insert(components: Component[], component: Component, beforeId?: string) {
    const index = beforeId === undefined ? components.length : components.findIndex((item) => item.id === beforeId && occupiesCell(item))
    if (index < 0) return false
    components.splice(index, 0, component)
    return true
}

function update(draft: WorkspaceDocument, component: Component, changes: Extract<StructureOperation, { type: "component.update" }>["changes"]) {
    if (!allowsPatch(component, changes)) return false
    const { fieldLabels, time, series, splitBy, appearance, analysis, kpi, columns, controls, ...attributes } = changes
    if (columns && !patchTableColumns(draft, component, columns)) return false
    if (controls !== undefined) {
        if (component.type !== "table" || !supportsEdit(component, "controls", draft)) return false
        if (controls?.length) component.controls = controls
        else delete component.controls
    }
    if (kpi !== undefined) {
        if (component.type !== "count" && component.type !== "metric") return false
        if (kpi) component.kpi = { ...component.kpi, ...kpi }
        else delete component.kpi
    }
    if (attributes.period !== undefined && !attributes.title && (component.type === "count" || component.type === "metric")) {
        component.title = periodTitle(component, attributes.period)
    }
    for (const [key, value] of Object.entries(attributes)) {
        if (value === null) Reflect.deleteProperty(component, key)
        else Object.assign(component, { [key]: value })
    }
    if (appearance !== undefined || analysis !== undefined || series !== undefined || splitBy !== undefined || time) {
        if (component.type !== "chart" || !patchChart(draft, component, { appearance, analysis, series, splitBy, time })) return false
    }
    if ((component.type === "metric" || component.type === "chart") && (fieldLabels || component.fieldLabels)) {
        const query = draft.queries.find((query) => query.id === component.queryId)
        if (!query) return false
        // Retain unrelated names, pruning only old keys that disappeared after a binding change.
        const fields = statisticFields(component, query)
        const merged = new Map(component.fieldLabels?.filter((entry) => fields.has(entry.field)).map((entry) => [entry.field, entry]))
        for (const entry of fieldLabels ?? []) {
            if (!fields.has(entry.field)) return false
            merged.set(entry.field, entry)
            const extra = component.type === "chart" && component.series?.find((item) => item.field === entry.field)
            if (extra && extra.label) extra.label = entry.label
        }
        if (merged.size) component.fieldLabels = Array.from(merged.values())
        else delete component.fieldLabels
    }
    return true
}

// Recognize a repeated patch separately from an invalid operation. Never persist a no-op as another version.
export function sameComponentUpdate(current: WorkspaceDocument, patch: Extract<StructureOperation, { type: "component.update" }>) {
    const draft = structuredClone(current)
    const component = draft.components.find(item => item.id === patch.componentId)
    return !!component && update(draft, component, patch.changes) && isDeepStrictEqual(draft, current)
}

function hasDanglingReference(draft: WorkspaceDocument, removed: Set<string>) {
    if (draft.actions?.some((action) => removed.has(action.trigger.componentId))) return true
    return draft.components.some((item) =>
        (item.type === "detail" && item.rowFrom && removed.has(item.rowFrom.componentId)) ||
        (item.type === "table" && item.rowsFrom && removed.has(item.rowsFrom.componentId)),
    )
}

// A drawer may share its parent table's query. Only queries that require a selected row must stay private to the link.
function requiresSelection(current: WorkspaceDocument, queryId: string) {
    const consumers = current.components.filter((item) => item.type !== "placeholder" && item.queryId === queryId)
    return consumers.length > 0 && consumers.every((item) =>
        (item.type === "table" && item.rowsFrom) || (item.type === "detail" && item.rowFrom),
    )
}

function addComponent(current: WorkspaceDocument, draft: WorkspaceDocument,
    operation: Extract<StructureOperation, { type: "component.add" }>, removed: ReadonlySet<string>) {
    const { queries, components } = draft
    const { component } = operation
    if (removed.has(component.id) || components.some((item) => item.id === component.id)) return false
    if (!queries.some((query) => query.id === component.queryId)) return false
    if (requiresSelection(current, component.queryId)) return false
    if (component.type === "detail" && component.rowFrom) {
        const parent = components.find(item => item.id === component.rowFrom!.componentId)
        if (parent?.type !== "table" || parent.rowsFrom || parent.queryId !== component.queryId ||
            component.panel || component.pageFilters || component.layout || operation.beforeId) return false
    }
    return insert(components, component, operation.beforeId)
}

function editColumn(draft: WorkspaceDocument, component: Component,
    operation: Extract<StructureOperation, { type: "column.width" | "column.format" }>) {
    if (component.type !== "table" || !draft.queries.find((q) => q.id === component.queryId)?.fields.includes(operation.field)) return false
    const columns = component.columns ??= []
    const index = columns.findIndex((c) => c.field === operation.field)
    const prior = columns[index] ?? { field: operation.field }
    if (operation.type === "column.format") {
        if (!supportsEdit(component, "formatField") || prior.dictionary?.length) return false
        // A format is a complete unit. Do not inherit an old scale or currency.
        const { format: _f, currency: _c, precision: _p, scale: _s, timeZone: _z, ...rest } = prior
        columns[index < 0 ? columns.length : index] = { ...rest, ...operation.display }
    } else {
        if (!supportsEdit(component, "columns")) return false
        columns[index < 0 ? columns.length : index] = { ...prior, width: operation.width }
    }
    return true
}

function editExistingComponent(draft: WorkspaceDocument,
    operation: Exclude<StructureOperation, { type: "component.add" | "query.add" }>,
    removed: Set<string>, released: Set<string>) {
    const { components } = draft
    const index = components.findIndex((item) => item.id === operation.componentId)
    const component = components[index]
    if (!component) return false
    switch (operation.type) {
        case "table.columns":
            return operation.appendFields === undefined && patchTableColumns(draft, component, operation.columns)
        case "column.width":
        case "column.format":
            return editColumn(draft, component, operation)
        case "component.update":
            return update(draft, component, operation.changes)
        case "component.remove":
            if (!supportsEdit(component, "remove")) return false
            components.splice(index, 1)
            removed.add(component.id)
            if (component.type !== "placeholder") released.add(component.queryId)
            return true
        case "layout.update":
            if (!supportsEdit(component, "resize")) return false
            setComponentWidth(component, operation.width)
            return true
        case "component.move": {
            if (!supportsEdit(component, "move")) return false
            const visible = components.filter((item) => item !== component && occupiesCell(item))
            if (!insert(visible, component, operation.beforeId)) return false
            components.splice(0, components.length, ...orderVisibleComponents(components, visible))
            return true
        }
    }
}

function finalizeBatch(current: WorkspaceDocument, draft: WorkspaceDocument, operations: StructureOperation[],
    removed: Set<string>, released: Set<string>) {
    const { queries, components } = draft
    for (const id of withOwnedViews(current, removed)) {
        if (removed.has(id)) continue
        const index = components.findIndex(c => c.id === id)
        const item = components[index]
        if (!item || item.type === "placeholder") return
        removed.add(id)
        released.add(item.queryId)
        components.splice(index, 1)
    }
    if ((!components.length && !draft.apiActions?.length) || hasDanglingReference(draft, removed)) return
    const used = new Set(components.flatMap((item) => item.type === "placeholder" ? [] : [item.queryId]))
    if (operations.some((op) => op.type === "query.add" && !used.has(op.query.id))) return
    draft.queries = queries.filter((item) => used.has(item.id) || !released.has(item.id))
    if ((!draft.queries.length && !draft.apiActions?.length) || isDeepStrictEqual(current, draft)) return
    return draft
}

/** Replay a structural batch without modifying its inputs. Final schema and data bindings are checked by checkDraft. */
export function applyStructure(current: WorkspaceDocument, operations: StructureOperation[]): WorkspaceDocument | undefined {
    const draft = structuredClone(current)
    const { queries } = draft
    const removed = new Set<string>()
    const released = new Set<string>()
    // Nested column rules and controls in the resulting draft must not alias their replay evidence.
    for (const operation of structuredClone(operations)) {
        if (operation.type === "query.add") {
            if (queries.some((query) => query.id === operation.query.id)) return
            queries.push(operation.query)
            continue
        }
        if (operation.type === "component.add") {
            if (!addComponent(current, draft, operation, removed)) return
            continue
        }
        if (!editExistingComponent(draft, operation, removed, released)) return
    }
    return finalizeBatch(current, draft, operations, removed, released)
}
