import { withOwnedViews } from "../../../shared/workspace-subviews.js"
import { allowsPatch, supportsEdit } from "../../../shared/schemas/workspace-blocks/capabilities.js"
import { compatibleScale } from "../../../shared/schemas/workspace-blocks/table-format.js"
import { isDeepStrictEqual } from "node:util"
import type { WorkspaceDocument, WorkspaceTableColumn } from "../../../shared/schemas/workspace.js"
import { statisticFields } from "../../../shared/schemas/workspace-blocks/statistic-labels.js"
import { occupiesCell, orderVisibleComponents } from "../../../shared/workspace-layout.js"
import type { StructureOperation } from "./schemas/operations.js"

type Document = Extract<WorkspaceDocument, { version: 2 }>
type Component = Document["components"][number]

// Both operation shapes patch the same projected fields. Keep unmentioned private display plans and column settings.
export function patchTableColumns(draft: Document, component: Component, patches: WorkspaceTableColumn[]) {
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

function update(draft: Document, component: Component, changes: Extract<StructureOperation, { type: "component.update" }>["changes"]) {
    if (!allowsPatch(component, changes)) return false
    const { fieldLabels, time, series, splitBy, appearance, analysis, links, kpi, columns, controls, ...attributes } = changes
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
    for (const [key, value] of Object.entries(attributes)) {
        if (value === null) Reflect.deleteProperty(component, key)
        else Object.assign(component, { [key]: value })
    }
    if (links !== undefined) {
        if (component.type !== "chart") return false
        if (links?.length) component.links = [...links]
        else delete component.links
    }
    for (const [key, patch] of [["appearance", appearance], ["analysis", analysis]] as const) {
        if (patch === undefined) continue
        if (component.type !== "chart") return false
        const options = patch && Object.entries({ ...component[key], ...patch }).filter(([, value]) => value != null)
        if (options?.length) component[key] = Object.fromEntries(options)
        else delete component[key]
    }
    if (series !== undefined || splitBy !== undefined) {
        if (component.type !== "chart") return false
        if (series !== undefined) {
            if (series?.length) {
                const previous = new Map(component.series?.map((item) => [item.field, item]))
                component.series = series.map(({ mark, ...item }) => {
                    const next = { ...previous.get(item.field), ...item }
                    if (mark === null) delete next.mark
                    else if (mark) next.mark = mark
                    return next
                })
            } else delete component.series
        }
        if (splitBy !== undefined && splitBy !== component.splitBy) {
            const query = draft.queries.find((q) => q.id === component.queryId)
            if (!query?.groupBy?.includes(component.xField)) return false
            const prior = component.splitBy
            if (prior || (splitBy && !query.groupBy.includes(splitBy))) {
                if (draft.components.some((item) => item !== component && item.type !== "placeholder" &&
                    item.queryId === component.queryId)) return false
                if (prior) {
                    query.groupBy = query.groupBy.filter((field) => field !== prior)
                    query.fields = query.fields.filter((field) => field !== prior)
                }
                if (splitBy && !query.groupBy.includes(splitBy)) {
                    query.groupBy.push(splitBy)
                    query.fields.push(splitBy)
                }
            }
            if (splitBy) component.splitBy = splitBy
            else delete component.splitBy
        }
    }
    if (time) {
        if (component.type !== "chart") return false
        const prior = component.time
        if (time.range && time.range !== "custom" && prior?.range === "custom") {
            delete prior.from
            delete prior.to
        }
        component.time = { range: "all", ...prior, ...time }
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
    if (current.version !== 2) return false
    const draft = structuredClone(current)
    const component = draft.components.find(item => item.id === patch.componentId)
    return !!component && update(draft, component, patch.changes) && isDeepStrictEqual(draft, current)
}

// Removing an independent view retires only its chart links. Dependencies that
// control which rows can be read must instead be resolved explicitly.
export function withoutRemovedLinks(component: Component, removed: ReadonlySet<string>): Component {
    if (component.type !== "chart" || !component.links?.some((id) => removed.has(id))) return component
    const { links, ...chart } = component
    const remaining = links.filter((id) => !removed.has(id))
    return remaining.length ? { ...chart, links: remaining } : chart
}

function hasDanglingReference(draft: Document, removed: Set<string>) {
    if (draft.actions?.some((action) => removed.has(action.trigger.componentId))) return true
    return draft.components.some((item) =>
        (item.type === "count" && item.filtersFrom && removed.has(item.filtersFrom.tableId)) ||
        (item.type === "detail" && item.rowFrom && removed.has(item.rowFrom.componentId)) ||
        (item.type === "table" && item.rowsFrom && removed.has(item.rowsFrom.componentId)),
    )
}

// A drawer may share its parent table's query. Only queries that require a selected row must stay private to the link.
function requiresSelection(current: Document, queryId: string) {
    const consumers = current.components.filter((item) => item.type !== "placeholder" && item.queryId === queryId)
    return consumers.length > 0 && consumers.every((item) =>
        (item.type === "table" && item.rowsFrom) || (item.type === "detail" && item.rowFrom),
    )
}

/** Replay a structural batch without modifying its inputs. Final schema and data bindings are checked by checkDraft. */
export function applyStructure(current: WorkspaceDocument, operations: StructureOperation[]): Document | undefined {
    if (current.version !== 2) return
    const draft = structuredClone(current)
    const { components, queries } = draft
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
            const { component } = operation
            if (removed.has(component.id) || components.some((item) => item.id === component.id)) return
            if (!queries.some((query) => query.id === component.queryId)) return
            if (requiresSelection(current, component.queryId)) return
            if (component.type === "detail" && component.rowFrom) {
                const parent = components.find(item => item.id === component.rowFrom!.componentId)
                if (parent?.type !== "table" || parent.rowsFrom || parent.queryId !== component.queryId ||
                    component.panel || component.pageFilters || component.layout || operation.beforeId) return
            }
            if (!insert(components, component, operation.beforeId)) return
            continue
        }
        const index = components.findIndex((item) => item.id === operation.componentId)
        const component = components[index]
        if (!component) return
        switch (operation.type) {
            case "table.columns":
                if (operation.appendFields !== undefined || !patchTableColumns(draft, component, operation.columns)) return
                break
            case "column.width":
            case "column.format": {
                if (component.type !== "table" || !queries.find((q) => q.id === component.queryId)?.fields.includes(operation.field)) return
                const columns = component.columns ??= []
                const index = columns.findIndex((c) => c.field === operation.field)
                const prior = columns[index] ?? { field: operation.field }
                if (operation.type === "column.format") {
                    if (!supportsEdit(component, "formatField") || prior.dictionary?.length) return
                    // A format is a complete unit. Do not inherit an old scale or currency.
                    const { format: _f, currency: _c, precision: _p, scale: _s, timeZone: _z, ...rest } = prior
                    columns[index < 0 ? columns.length : index] = { ...rest, ...operation.display }
                } else {
                    if (!supportsEdit(component, "columns")) return
                    columns[index < 0 ? columns.length : index] = { ...prior, width: operation.width }
                }
                break
            }
            case "component.update":
                if (!update(draft, component, operation.changes)) return
                break
            case "component.remove":
                if (!supportsEdit(component, "remove")) return
                components.splice(index, 1)
                removed.add(component.id)
                if (component.type !== "placeholder") released.add(component.queryId)
                break
            case "layout.update":
                if (!supportsEdit(component, "resize")) return
                if (operation.width === "auto") delete component.layout
                else component.layout = { width: operation.width }
                break
            case "component.move": {
                if (!supportsEdit(component, "move")) return
                const visible = components.filter((item) => item !== component && occupiesCell(item))
                if (!insert(visible, component, operation.beforeId)) return
                components.splice(0, components.length, ...orderVisibleComponents(components, visible))
                break
            }
        }
    }
    for (const id of withOwnedViews(current, removed)) {
        if (removed.has(id)) continue
        const index = components.findIndex(c => c.id === id)
        const item = components[index]
        if (!item || item.type === "placeholder") return
        removed.add(id)
        released.add(item.queryId)
        components.splice(index, 1)
    }
    if (!components.length || hasDanglingReference(draft, removed)) return
    if (removed.size) draft.components = components.map((item) => withoutRemovedLinks(item, removed))
    const used = new Set(components.flatMap((item) => item.type === "placeholder" ? [] : [item.queryId]))
    if (operations.some((op) => op.type === "query.add" && !used.has(op.query.id))) return
    draft.queries = queries.filter((item) => used.has(item.id) || !released.has(item.id))
    if (!draft.queries.length || isDeepStrictEqual(current, draft)) return
    return draft
}
