import type { AppliedFilters } from "./workspace-filter-state.js"
import type { WorkspaceDocument, WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { TableQueryState } from "../../../../components/workspace-blocks/table/use-table-state.js"
import type { Controls } from "../../../../components/workspace-blocks/shared/control-values.js"

export type RowSelection = NonNullable<WorkspaceRuntimeParams["parent"]>
type Link = NonNullable<WorkspaceRuntimeParams["link"]>

export function tableReadParams(params: WorkspaceRuntimeParams, parent?: RowSelection, link?: Link): WorkspaceRuntimeParams {
    if (parent) return { ...params, parent }
    return link ? { ...params, link } : params
}

export type TableState<Scope> = {
    offset: number
    query?: TableQueryState
    selection?: { scope: Scope; params: RowSelection }
}
type Views = Extract<WorkspaceDocument["components"][number], { type: "table" }>["views"]
export type TableStates<Scope> = Map<string, TableState<Scope> & { key: string; views?: Views }>
export type WorkspaceState<Scope> = {
    tables: TableStates<Scope>
    filters?: AppliedFilters
}
type Bindings<Scope> = {
    tables: TableStates<Scope>
    linkedTables: ReadonlyMap<string, { children: string[] }>
}
export type WorkspaceEvent<Scope> =
    | { type: "table"; id: string; change: Partial<TableState<Scope>> }
    | ({ type: "filters"; previous: Controls } & AppliedFilters)
    | { type: "sourceReset"; datasourceId: string }

export function currentTableState<Scope>(defaults: TableStates<Scope>, states: TableStates<Scope>, id: string) {
    const initial = defaults.get(id)
    const stored = states.get(id)
    if (!stored || stored.key !== initial?.key) return initial
    const name = stored.query?.viewName
    if (name && (stored.views || initial.views)) {
        const before = stored.views?.find(view => view.name === name)
        const after = initial.views?.find(view => view.name === name)
        if (!after || JSON.stringify(before?.options) !== JSON.stringify(after.options)) {
            return { ...initial, offset: 0, query: { local: stored.query?.local, viewName: after?.name, options: after?.options } }
        }
    }
    return stored
}

function changeTable<Scope>(bindings: Bindings<Scope>, tables: TableStates<Scope>, id: string, change: Partial<TableState<Scope>>) {
    const current = currentTableState(bindings.tables, tables, id)
    if (!current) return tables
    const offset = change.query ? 0 : change.offset ?? current.offset
    const query = change.query ?? current.query
    // Any parent refresh, including one at the same offset, invalidates the row selection.
    const selection = change.selection
    if (offset === current.offset && selection === current.selection &&
        (query === current.query || JSON.stringify(query) === JSON.stringify(current.query))) return tables
    const next = new Map(tables).set(id, { key: current.key, views: bindings.tables.get(id)?.views, offset, selection, query })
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
    const changed = (id: string) => JSON.stringify(event.previous[id]) !== JSON.stringify(event.values[id])
    // Applying a cleared filter after rebinding must forget the old binding's input.
    if (state.filters?.keys === event.keys && !Array.from(event.keys.keys()).some(changed)) return state
    let tables = state.tables
    for (const item of document.components) {
        if ("pageFilters" in item && item.pageFilters?.some(control => changed(control.id))) {
            tables = changeTable(bindings, tables, item.id, { offset: 0 })
        }
    }
    return { ...state, tables, filters: { keys: event.keys, values: event.values } }
}
