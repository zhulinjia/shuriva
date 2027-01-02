import { defaultControlValues, type Controls } from "../../../../components/workspace-blocks/shared/control-values.js"
import { subviewOf } from "@shared/workspace-subviews"
import { controlBinding } from "@shared/control-binding"
import { reservedConditions } from "../../../../../shared/schemas/workspace-blocks/table-views.js"
import type { TableQueryParams } from "../../../../../shared/schemas/table-query.js"
import { WORKSPACE_QUERY_FILTER_LIMIT, type WorkspaceControl, type WorkspaceDocument, type WorkspaceRuntimeParams } from "../../../../../shared/schemas/workspace.js"

export function tableControlIssue(fixed: number, options?: TableQueryParams) {
    const rules = options?.where?.groups.reduce((n, group) => n + group.rules.length, 0) ?? 0
    if (fixed + rules + Number(!!options?.search) > WORKSPACE_QUERY_FILTER_LIMIT) {
        return `固定条件、搜索和筛选合计最多 ${WORKSPACE_QUERY_FILTER_LIMIT} 项，请减少条件。`
    }
}

export function pageFilterIssue(document: WorkspaceDocument, component: Extract<WorkspaceDocument["components"][number], { type: "table" }>,
    values: Controls, local: Controls | undefined, options?: TableQueryParams) {
    const query = document.queries.find(q => q.id === component.queryId)
    const count = reservedConditions((query?.filters.length ?? 0) + (component.period ? 2 : 0), component.pageFilters, values)
    return tableControlIssue(reservedConditions(count, component.controls, local ?? defaultControlValues(component.controls ?? [])), options)
}

// State is tied to the table and its effective controls, independently of its siblings.
export function tableInteractionKey(document: WorkspaceDocument, tableId: string,
    filterKeys = pageFilterBindings(document).filterKeys) {
    const component = document.components.find((item) => item.id === tableId)
    if (component?.type !== "table") return tableId
    const parentId = "rowsFrom" in component && component.rowsFrom?.componentId
    const parent = parentId && document.components.find(item => item.id === parentId)
    const received = [component, parent].flatMap(item =>
        item && "pageFilters" in item && item.pageFilters ? item.pageFilters.map(c => filterKeys.get(c.id)) : [])
    return JSON.stringify([tableId, componentReadKey(document, tableId), received])
}

type Component = WorkspaceDocument["components"][number]

function relativePeriod(component?: Component, chart?: WorkspaceRuntimeParams["chart"]) {
    if (!component || component.type === "placeholder") return false
    if (component.type === "chart" && chart?.anchor !== undefined) return false
    const range = component.period?.range ?? (component.type === "chart" ? (chart ?? component.time)?.range : undefined)
    return !!range && range.type !== "fixed"
}

// A drawer or a related table inherits the source's range, including a temporary chart override.
export function followsCalendar(document: WorkspaceDocument, component: Component, params: WorkspaceRuntimeParams) {
    if (relativePeriod(component, params.chart)) return true
    const parentId = component.type === "detail" ? component.rowFrom?.componentId
        : "rowsFrom" in component ? component.rowsFrom?.componentId : undefined
    const parent = parentId ? document.components.find(item => item.id === parentId) : undefined
    if (relativePeriod(parent)) return true
    const owner = params.link?.componentId ?? subviewOf(component)?.ownerId ?? subviewOf(parent)?.ownerId
    return !!owner && relativePeriod(document.components.find(item => item.id === owner), params.link?.chart)
}

// Only bindings that can change this component's rows belong to its query identity.
export function componentReadKey(document: WorkspaceDocument, id: string) {
    const component = document.components.find((item) => item.id === id)
    if (!component || component.type === "placeholder") return ""
    const query = document.queries.find((item) => item.id === component.queryId)
    const rowsFrom = "rowsFrom" in component ? component.rowsFrom : undefined
    const linked = component.type === "detail" ? component.rowFrom?.componentId : rowsFrom?.componentId
    const table = linked ? document.components.find((item) => item.id === linked && item.type === "table") : undefined
    const tableQuery = table?.type === "table" ? document.queries.find((item) => item.id === table.queryId) : undefined
    const controls = rowsFrom && table?.type === "table" ? table.controls : undefined
    // Private reads depend on the owning query and its filter bindings.
    const view = subviewOf(component) ?? subviewOf(table)
    const record = component.type === "table" ? component.recordView : undefined
    const source = view ? document.components.find(c => c.id === view.ownerId) : undefined
    return JSON.stringify([
        source && source.type !== "placeholder" ? [view, source, document.queries.find(q => q.id === source.queryId)] : undefined,
        document.version, component.type, query, "pageFilters" in component ? component.pageFilters?.map(controlBinding) : undefined,
        component.type === "chart" ? [component.xField, component.yField, component.chartType === "scatter",
            component.splitBy, component.series?.map((s) => s.field)] : undefined,
        record?.kind === "cards" || record?.kind === "list" ? undefined : record,
        "controls" in component ? component.controls?.map(controlBinding) : undefined,
        component.type === "count" ? [component.filters, component.display?.type] : undefined,
        "period" in component ? component.period : undefined,
        "rowFrom" in component ? component.rowFrom : rowsFrom,
        tableQuery, controls?.map(controlBinding), table?.type === "table" ? [table.period, table.pageFilters?.map(controlBinding)] : undefined,
    ])
}

// Page input belongs to its declared receivers and field bindings. A card's
// private predicates must refresh its rows without resetting other receivers.
export function pageFilterBindings(document: WorkspaceDocument) {
    const controls = new Map<string, WorkspaceControl>()
    const receivers = new Map<string, string[]>()
    for (const component of document.components) {
        if (component.type === "placeholder" || !component.pageFilters?.length) continue
        const query = document.queries.find(q => q.id === component.queryId)
        for (const control of component.pageFilters) {
            controls.set(control.id, control)
            const list = receivers.get(control.id) ?? []
            list.push(JSON.stringify([component.id, component.type, component.queryId, query?.datasourceId,
                query?.table, query?.sql, controlBinding(control)]))
            receivers.set(control.id, list)
        }
    }
    const filterKeys = new Map([...receivers].map(([id, list]) => [id, JSON.stringify(list.sort())]))
    return { filterKeys, controls: [...controls.values()] }
}

export type AppliedFilters = { keys: ReadonlyMap<string, string>; values: Controls }

export function appliedPageFilters({ controls, filterKeys }: ReturnType<typeof pageFilterBindings>, saved?: AppliedFilters): Controls {
    if (!saved) return defaultControlValues(controls)
    const entries: [string, Controls[string]][] = []
    for (const { id, defaultValue } of controls) {
        if (saved.keys.get(id) === filterKeys.get(id)) {
            // A missing entry after Apply means the user cleared this default.
            if (Object.hasOwn(saved.values, id)) entries.push([id, saved.values[id]!])
        } else if (defaultValue !== undefined) entries.push([id, defaultValue])
    }
    return Object.fromEntries(entries)
}
