import type { WorkspaceDocument, WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { TableQueryState } from "../../../../components/workspace-blocks/table/use-table-state.js"
import { retainControlValues, type Controls } from "../../../../components/workspace-blocks/shared/control-values.js"

export type RowSelection = NonNullable<WorkspaceRuntimeParams["parent"]>
type Link = NonNullable<WorkspaceRuntimeParams["link"]>
export function tableReadParams(params: WorkspaceRuntimeParams, parent?: RowSelection, link?: Link): WorkspaceRuntimeParams {
    if (parent) return { ...params, parent: link ? { ...parent, link } : parent }
    return link ? { ...params, link } : params
}

export type TableState<Scope> = {
    shared: Controls
    offset: number
    query?: TableQueryState
    selection?: { scope: Scope; params: RowSelection }
}
export type TableStates<Scope> = Map<string, TableState<Scope> & { key: string }>
export type WorkspaceState<Scope> = {
    tables: TableStates<Scope>
    filters?: { key: string; values: Controls }
}
type Bindings<Scope> = {
    tables: TableStates<Scope>
    linkedTables: ReadonlyMap<string, { children: string[] }>
}
export type WorkspaceEvent<Scope> =
    | { type: "table"; id: string; change: Partial<TableState<Scope>> }
    | { type: "filters"; key: string; values: Controls; previous: Controls }
    | { type: "sourceReset"; datasourceId: string }

export function currentTableState<Scope>(defaults: TableStates<Scope>, states: TableStates<Scope>, id: string) {
    const initial = defaults.get(id)
    const stored = states.get(id)
    return stored && stored.key === initial?.key ? stored : initial
}

function changeTable<Scope>(bindings: Bindings<Scope>, tables: TableStates<Scope>, id: string, change: Partial<TableState<Scope>>) {
    const current = currentTableState(bindings.tables, tables, id)
    if (!current) return tables
    const offset = change.query ? 0 : change.offset ?? current.offset
    const query = change.query ?? current.query
    const shared = change.shared === undefined ? current.shared : retainControlValues(current.shared, change.shared)
    // Any parent refresh, including one at the same offset, invalidates the row selection.
    const selection = change.selection
    if (shared === current.shared && query === current.query && offset === current.offset && selection === current.selection) return tables
    const next = new Map(tables).set(id, { key: current.key, shared, offset, selection, query })
    for (const childId of bindings.linkedTables.get(id)?.children ?? []) {
        const child = currentTableState(bindings.tables, tables, childId)
        if (child) next.set(childId, { ...child, offset: 0, selection: undefined })
    }
    return next
}

export function transition<Scope>(document: WorkspaceDocument, bindings: Bindings<Scope>, state: WorkspaceState<Scope>,
    event: WorkspaceEvent<Scope>): WorkspaceState<Scope> {
    if (event.type === "table") {
        const tables = changeTable(bindings, state.tables, event.id, event.change)
        return tables === state.tables ? state : { ...state, tables }
    }
    if (event.type === "sourceReset") {
        const queries = new Set(document.queries.filter(q => q.datasourceId === event.datasourceId).map(q => q.id))
        let tables = state.tables
        for (const item of document.components) {
            if (item.type === "placeholder" || !queries.has(item.queryId)) continue
            if (tables.get(item.id)?.selection) tables = changeTable(bindings, tables, item.id, { offset: 0 })
        }
        return tables === state.tables ? state : { ...state, tables }
    }
    if (event.type === "filters") {
        const changed = (id: string) => JSON.stringify(event.previous[id]) !== JSON.stringify(event.values[id])
        let tables = state.tables
        for (const item of document.components) {
            if ("pageFilters" in item && item.pageFilters?.some(control => changed(control.id))) {
                tables = changeTable(bindings, tables, item.id, { offset: 0 })
            }
        }
        return { ...state, tables, filters: { key: event.key, values: event.values } }
    }
    return state
}
