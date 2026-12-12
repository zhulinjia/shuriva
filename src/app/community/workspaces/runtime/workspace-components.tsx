import { memo, useId, useMemo, useState } from "react"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { WorkspaceDocument, WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import { WorkspaceFilterControls } from "./workspace-filter-controls"
import { componentReadKey, tableInteractionKey, defaultControlValues, retainControlValues, sharedFilterGroups } from "./workspace-filter-state"
import { LegacyWorkspaceComponent } from "./workspace-legacy-component"
import { InteractiveCount, InteractiveSingleValue, InteractiveWorkspaceTable, type WorkspaceQueryScope } from "./workspace-runtime-components"

type InteractiveDocument = Extract<WorkspaceDocument, { version: 2 }>
type DetailComponent = Extract<InteractiveDocument["components"][number], { type: "detail" }>
type SavedVersion = Pick<StoredWorkspace, "id" | "revision">
type Controls = NonNullable<WorkspaceRuntimeParams["controls"]>
type TableState = { shared: Controls; offset: number }
type TableStates = Map<string, TableState & { key: string }>
type ReadBinding = { scope: WorkspaceQueryScope; savedVersion?: SavedVersion }
const noControls: Controls = {}

// A table can expose different subsets of its shared filters to different cards.
const BoundCount = memo(InteractiveCount, (previous, next) =>
    previous.context === next.context
    && previous.component === next.component
    && previous.source === next.source
    && previous.selected === next.selected
    && previous.editDisabled === next.editDisabled
    && previous.onEdit === next.onEdit
    && retainControlValues(previous.controls, next.controls) === previous.controls,
)

function getReadBinding(document: WorkspaceDocument, id: string, saved: StoredWorkspace | null, instance: string): ReadBinding {
    const key = componentReadKey(document, id)
    if (saved && (document === saved.document || key === componentReadKey(saved.document, id))) {
        return { savedVersion: { id: saved.id, revision: saved.revision }, scope: ["saved", saved.id, saved.revision] }
    }
    return { scope: ["draft", instance, key] }
}

function getWorkspaceBindings(document: WorkspaceDocument, saved: StoredWorkspace | null, instance: string) {
    const queries = new Map(document.queries.map((query) => [query.id, query]))
    const showSource = new Set(document.queries.map((query) => query.datasourceId)).size > 1
    const linkedDetails = new Map<string, DetailComponent>()
    if (document.version === 2) {
        for (const component of document.components) {
            if (component.type === "detail" && component.rowFrom) linkedDetails.set(component.rowFrom.componentId, component)
        }
    }
    const groups = sharedFilterGroups(document)
    const tables: TableStates = new Map()
    const reads = new Map<string, ReadBinding>()
    for (const component of document.components) {
        reads.set(component.id, getReadBinding(document, component.id, saved, instance))
        if (component.type !== "table") continue
        const controls = groups.get(component.id)?.controls ?? []
        tables.set(component.id, {
            key: tableInteractionKey(document, component.id, controls),
            shared: defaultControlValues(controls),
            offset: queries.get(component.queryId)?.offset ?? 0,
        })
    }
    return { queries, showSource, linkedDetails, groups, tables, reads }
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
    sourceNames,
    editCount,
}: {
    document: WorkspaceDocument
    saved: StoredWorkspace | null
    sourceNames: ReadonlyMap<string, string>
    editCount: { targetId: string | null; disabled: boolean; select: (id: string) => void }
}) {
    const instance = useId()
    const bindings = useMemo(() => getWorkspaceBindings(document, saved, instance), [document, saved, instance])
    const [tableStates, setTableStates] = useState<TableStates>(() => new Map())

    function updateTableState(tableId: string, update: Partial<TableState>) {
        setTableStates((states) => {
            const current = currentTableState(bindings.tables, states, tableId)
            if (!current) return states
            const offset = update.offset ?? current.offset
            const shared = update.shared === undefined ? current.shared : retainControlValues(current.shared, update.shared)
            if (shared === current.shared && offset === current.offset) return states
            return new Map(states).set(tableId, { key: current.key, shared, offset })
        })
    }

    return (
        <div className="grid gap-4 p-5 md:p-7">
            {Array.from(bindings.groups, ([tableId, group]) => (
                <section key={bindings.tables.get(tableId)?.key} aria-label={`${group.title}共享筛选`} className="min-w-0 rounded-lg border bg-card">
                    <h2 className="px-4 pt-3 text-label font-medium">{group.title} · 共享筛选</h2>
                    <WorkspaceFilterControls
                        controls={group.controls}
                        shared
                        onApply={(shared) => updateTableState(tableId, { shared, offset: 0 })}
                    />
                </section>
            ))}
            {document.components.map((component) => {
                const tableId = component.type === "count" ? component.filtersFrom?.tableId : component.id
                const state = currentTableState(bindings.tables, tableStates, tableId)
                return (
                    <WorkspaceBlock
                        key={component.type === "table" ? state?.key : component.id}
                        document={document}
                        component={component}
                        bindings={bindings}
                        sourceNames={sourceNames}
                        shared={state?.shared ?? noControls}
                        offset={component.type === "table" ? state?.offset : undefined}
                        selected={component.type === "count" && editCount.targetId === component.id}
                        editDisabled={component.type === "count" && editCount.disabled}
                        onEdit={editCount.select}
                        onTableChange={updateTableState}
                    />
                )
            })}
        </div>
    )
}

const WorkspaceBlock = memo(function WorkspaceBlock({
    document,
    component,
    bindings,
    sourceNames,
    shared,
    offset,
    selected,
    editDisabled,
    onEdit,
    onTableChange,
}: {
    document: WorkspaceDocument
    component: WorkspaceDocument["components"][number]
    bindings: ReturnType<typeof getWorkspaceBindings>
    sourceNames: ReadonlyMap<string, string>
    shared: Controls
    offset?: number
    selected: boolean
    editDisabled: boolean
    onEdit: (id: string) => void
    onTableChange: (id: string, update: Partial<TableState>) => void
}) {
    if (component.type === "placeholder") {
        return (
            <section className="min-w-0 rounded-lg border border-dashed border-border bg-muted/20 p-4">
                <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-label font-medium">{component.title}</h2>
                    <span className="rounded-md border border-border px-1.5 py-0.5 text-caption text-muted-foreground">待接入</span>
                </div>
                <p className="mt-2 text-label leading-relaxed text-muted-foreground">{component.description}</p>
            </section>
        )
    }

    const query = bindings.queries.get(component.queryId)
    const read = bindings.reads.get(component.id)
    if (!query || !read) return null
    const { savedVersion, scope } = read
    const source = bindings.showSource ? sourceNames.get(query.datasourceId) : undefined
    if (component.type === "count") {
        if (document.version !== 2) return null
        const binding = component.filtersFrom
        const controls = binding ? Object.fromEntries(Object.entries(shared).filter(([id]) => binding.controlIds.includes(id))) : noControls
        return (
            <BoundCount
                context={{ document, savedVersion, scope, datasourceId: query.datasourceId }}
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
        return <LegacyWorkspaceComponent component={component} query={query} source={source} savedVersion={savedVersion} />
    }
    if (component.type === "table") {
        const detail = bindings.linkedDetails.get(component.id)
        const detailQuery = detail && bindings.queries.get(detail.queryId)
        const detailBinding = detail && bindings.reads.get(detail.id)
        const sharedControls = bindings.groups.get(component.id)?.controls
        const localControls = "controls" in component
            ? component.controls?.filter((control) => !sharedControls?.some((item) => item.id === control.id))
            : undefined
        return (
            <InteractiveWorkspaceTable
                context={{ document, savedVersion, scope, datasourceId: query.datasourceId }}
                component={component}
                query={query}
                source={source}
                sharedValues={shared}
                localControls={localControls ?? []}
                offset={offset ?? query.offset}
                onPage={(nextOffset) => onTableChange(component.id, { offset: nextOffset })}
                linkedDetail={detail && detailQuery && detailBinding ? { component: detail, query: detailQuery, context: { document, datasourceId: detailQuery.datasourceId, ...detailBinding } } : undefined}
            />
        )
    }
    if (component.type === "detail" && "rowFrom" in component && component.rowFrom) return null
    return <InteractiveSingleValue context={{ document, savedVersion, scope, datasourceId: query.datasourceId }} component={component} query={query} source={source} />
})
