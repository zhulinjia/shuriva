import type { VersionReadScope, WorkspaceQueryScope } from "./use-workspace-component"
import { memo, useId, useMemo, useState } from "react"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { WorkspaceDocument, WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import { blockRegistry } from "@/components/workspace-blocks/registry"
import { WorkspaceFilterControls } from "@/components/workspace-blocks/shared/filter-controls"
import { defaultControlValues, retainControlValues, type Controls } from "@/components/workspace-blocks/shared/control-values"
import { BoundTable } from "./bound-table"
import { componentReadKey, tableInteractionKey, sharedFilterGroups } from "./workspace-filter-state"
import { LegacyWorkspaceComponent } from "./workspace-legacy-component"
import { BoundCount, BoundQuery } from "./bound-query"

type InteractiveDocument = Extract<WorkspaceDocument, { version: 2 }>
type DetailComponent = Extract<InteractiveDocument["components"][number], { type: "detail" }>
type RowSelection = NonNullable<WorkspaceRuntimeParams["parent"]>
type TableState = { shared: Controls; offset: number; selection?: { scope: WorkspaceQueryScope; params: RowSelection } }
type TableStates = Map<string, TableState & { key: string }>
const noControls: Controls = {}

function getQueryScope(document: WorkspaceDocument, id: string, saved: StoredWorkspace | null, instance: string): WorkspaceQueryScope {
    const key = componentReadKey(document, id)
    const version = saved ? { id: saved.id, revision: saved.revision } : undefined
    if (version && saved && (document === saved.document || key === componentReadKey(saved.document, id))) {
        return { kind: "saved", version }
    }
    return { kind: "draft", instance, binding: key, baseline: version }
}

function getWorkspaceBindings(
    document: WorkspaceDocument, saved: StoredWorkspace | null, instance: string, preview?: VersionReadScope,
) {
    const queries = new Map(document.queries.map((query) => [query.id, query]))
    const showSource = new Set(document.queries.map((query) => query.datasourceId)).size > 1
    const linkedDetails = new Map<string, DetailComponent>()
    const linkedTables = new Map<string, { keyField: string; keyType: "text" | "integer"; children: string[] }>()
    if (document.version === 2) {
        for (const component of document.components) {
            if (component.type === "detail" && component.rowFrom) linkedDetails.set(component.rowFrom.componentId, component)
            if (component.type === "table" && component.rowsFrom) {
                const { componentId, keyField, keyType } = component.rowsFrom
                const parent = linkedTables.get(componentId) ?? { keyField, keyType, children: [] }
                parent.children.push(component.id)
                linkedTables.set(componentId, parent)
            }
        }
    }
    const groups = sharedFilterGroups(document)
    const tables: TableStates = new Map()
    const reads = new Map<string, WorkspaceQueryScope>()
    for (const component of document.components) {
        reads.set(component.id, preview ?? getQueryScope(document, component.id, saved, instance))
        if (component.type !== "table") continue
        const controls = groups.get(component.id)?.controls ?? []
        tables.set(component.id, {
            key: tableInteractionKey(document, component.id, controls),
            shared: defaultControlValues(controls),
            offset: queries.get(component.queryId)?.offset ?? 0,
        })
    }
    return { queries, showSource, linkedDetails, linkedTables, groups, tables, reads }
}

function currentTableState(defaults: TableStates, states: TableStates, id?: string) {
    if (id === undefined) return
    const initial = defaults.get(id)
    const stored = states.get(id)
    return stored && stored.key === initial?.key ? stored : initial
}

export function LiveWorkspaceComponents({
    document,
    saved,
    actionsEnabled = false,
    versionScope,
    sourceNames,
    editCount,
    commitTable,
}: {
    document: WorkspaceDocument
    saved: StoredWorkspace | null
    actionsEnabled?: boolean
    versionScope?: VersionReadScope
    sourceNames: ReadonlyMap<string, string>
    editCount: { targetId: string | null; disabled: boolean; select: (id: string) => void }
    commitTable?: CommitTable
}) {
    const instance = useId()
    const bindings = useMemo(
        () => getWorkspaceBindings(document, saved, instance, versionScope),
        [document, saved, instance, versionScope],
    )
    const [tableStates, setTableStates] = useState<TableStates>(() => new Map())

    function updateTableState(tableId: string, update: Partial<TableState>) {
        setTableStates((states) => {
            const current = currentTableState(bindings.tables, states, tableId)
            if (!current) return states
            const offset = update.offset ?? current.offset
            const shared = update.shared === undefined ? current.shared : retainControlValues(current.shared, update.shared)
            // Every change to the parent invalidates the previous selection, even a refresh on the same page.
            const selection = update.selection
            if (shared === current.shared && offset === current.offset && selection === current.selection) return states
            const next = new Map(states).set(tableId, { key: current.key, shared, offset, selection })
            for (const childId of bindings.linkedTables.get(tableId)?.children ?? []) {
                const child = currentTableState(bindings.tables, states, childId)
                if (child) next.set(childId, { ...child, offset: 0 })
            }
            return next
        })
    }

    return (
        <div className="grid grid-cols-1 gap-4 pt-4 max-[880px]:pt-2">
            {Array.from(bindings.groups, ([tableId, group]) => (
                <section key={bindings.tables.get(tableId)?.key} aria-label={`${group.title}共享筛选`} className="min-w-0 rounded-lg border bg-card">
                    <h2 className="px-4 pt-3 text-label font-medium">{group.title} · 共享筛选</h2>
                    <WorkspaceFilterControls
                        controls={group.controls}
                        applied={currentTableState(bindings.tables, tableStates, tableId)?.shared ?? noControls}
                        shared
                        onApply={(shared) => updateTableState(tableId, { shared, offset: 0 })}
                    />
                </section>
            ))}
            {document.components.map((component) => {
                const tableId = component.type === "count" ? component.filtersFrom?.tableId : component.id
                const state = currentTableState(bindings.tables, tableStates, tableId)
                const parentId = "rowsFrom" in component && component.rowsFrom ? component.rowsFrom.componentId : component.id
                const selection = currentTableState(bindings.tables, tableStates, parentId)?.selection
                return (
                    <WorkspaceBlock
                        key={component.type === "table" ? state?.key : component.id}
                        document={document}
                        component={component}
                        bindings={bindings}
                        enabledActionIds={!versionScope && actionsEnabled ? saved?.enabledActionIds ?? [] : undefined}
                        sourceNames={sourceNames}
                        shared={state?.shared ?? noControls}
                        offset={component.type === "table" ? state?.offset : undefined}
                        rowSelection={selection && selection.scope === bindings.reads.get(parentId) ? selection.params : undefined}
                        selected={component.type === "count" && editCount.targetId === component.id}
                        editDisabled={component.type === "count" && editCount.disabled}
                        onEdit={editCount.select}
                        onTableChange={updateTableState}
                        commitTable={versionScope ? undefined : commitTable}
                    />
                )
            })}
        </div>
    )
}

type CommitTable = (table: Extract<InteractiveDocument["components"][number], { type: "table" }>) => void

const WorkspaceBlock = memo(function WorkspaceBlock({
    document,
    component,
    bindings,
    enabledActionIds,
    sourceNames,
    shared,
    offset,
    rowSelection,
    selected,
    editDisabled,
    onEdit,
    onTableChange,
    commitTable,
}: {
    document: WorkspaceDocument
    component: WorkspaceDocument["components"][number]
    bindings: ReturnType<typeof getWorkspaceBindings>
    enabledActionIds?: string[]
    sourceNames: ReadonlyMap<string, string>
    shared: Controls
    offset?: number
    rowSelection?: RowSelection
    selected: boolean
    editDisabled: boolean
    onEdit: (id: string) => void
    onTableChange: (id: string, update: Partial<TableState>) => void
    commitTable?: CommitTable
}) {
    if (component.type === "placeholder") return <blockRegistry.placeholder component={component} />

    const query = bindings.queries.get(component.queryId)
    const read = bindings.reads.get(component.id)
    if (!query || !read) return null
    const context = { document, scope: read, datasourceId: query.datasourceId }
    const sourceName = sourceNames.get(query.datasourceId)
    const source = component.type === "table" || component.type === "chart"
        ? [sourceName, query.table].filter(Boolean).join(" · ")
        : bindings.showSource ? sourceName : undefined
    if (component.type === "count") {
        if (document.version !== 2) return null
        const binding = component.filtersFrom
        const controls = binding ? Object.fromEntries(Object.entries(shared).filter(([id]) => binding.controlIds.includes(id))) : noControls
        return (
            <BoundCount
                context={context}
                component={component}
                controls={controls}
                source={source}
                selected={selected}
                editDisabled={editDisabled}
                onEdit={() => onEdit(component.id)}
            />
        )
    }
    if (document.version === 1) {
        if (component.type === "chart") return null
        return <LegacyWorkspaceComponent context={context} component={component} query={query} source={source} />
    }
    if (component.type === "table") {
        const linked = bindings.linkedTables.get(component.id)
        const parentId = "rowsFrom" in component ? component.rowsFrom?.componentId : undefined
        const detail = bindings.linkedDetails.get(component.id)
        const detailQuery = detail && bindings.queries.get(detail.queryId)
        const detailBinding = detail && bindings.reads.get(detail.id)
        const sharedControls = bindings.groups.get(component.id)?.controls
        const localControls = "controls" in component
            ? component.controls?.filter((control) => !sharedControls?.some((item) => item.id === control.id))
            : undefined
        return (
            <BoundTable
                context={context}
                commitTable={commitTable}
                component={component}
                enabledActionIds={enabledActionIds}
                query={query}
                source={source}
                sharedValues={shared}
                localControls={localControls ?? []}
                offset={offset ?? query.offset}
                onPage={(nextOffset) => onTableChange(component.id, { offset: nextOffset })}
                parentTitle={parentId && document.components.find((item) => item.id === parentId)?.title}
                parent={parentId ? rowSelection : undefined}
                relatedRows={linked && {
                    keyField: linked.keyField,
                    keyType: linked.keyType,
                    selected: rowSelection?.key,
                    select: (params) => onTableChange(component.id, { selection: params && { scope: read, params } }),
                }}
                linkedDetail={detail && detailQuery && detailBinding ? { component: detail, query: detailQuery, context: { document, datasourceId: detailQuery.datasourceId, scope: detailBinding } } : undefined}
            />
        )
    }
    if (component.type === "detail" && "rowFrom" in component && component.rowFrom) return null
    return <BoundQuery context={context} component={component} query={query} source={source} />
})
