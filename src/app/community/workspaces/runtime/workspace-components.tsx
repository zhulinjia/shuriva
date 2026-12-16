import { useQueryClient } from "@tanstack/react-query"
import { onWorkspaceResultsReset } from "../../queries"
import { WorkspaceSections } from "@/components/workspace-blocks/container/workspace-sections"
import { lazy, Suspense } from "react"
import type { VersionReadScope, WorkspaceQueryScope } from "./use-workspace-component"
import { memo, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import { ownedBlocks, subviewOf } from "@shared/workspace-subviews"
import { InspectContext } from "@/components/workspace-blocks/container/panel-context"
import { type WorkspaceDocument, type WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import { blockRegistry } from "@/components/workspace-blocks/registry"
import { WorkspaceFilterControls } from "@/components/workspace-blocks/shared/filter-controls"
import { defaultControlValues, type Controls } from "@/components/workspace-blocks/shared/control-values"
import { workspaceCells } from "../workspace-grid"
import { currentTableState, transition, type RowSelection, type TableState as State, type TableStates as States, type WorkspaceState } from "./workspace-events"
import { BoundTable } from "./bound-table"
import { componentReadKey, interactionKey, tableInteractionKey, sharedFilterGroups } from "./workspace-filter-state"
import { LegacyWorkspaceComponent } from "./workspace-legacy-component"
import { BoundCount, BoundQuery } from "./bound-query"

const OwnedPanel = lazy(() => import("./owned-panel"))
const BoundChart = lazy(() => import("./bound-chart"))

type InteractiveDocument = Extract<WorkspaceDocument, { version: 2 }>
type DetailComponent = Extract<InteractiveDocument["components"][number], { type: "detail" }>
type Point = NonNullable<WorkspaceRuntimeParams["link"]>
type TableState = State<WorkspaceQueryScope>
type TableStates = States<WorkspaceQueryScope>
const noControls: Controls = {}
const noActions: string[] = []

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
    const targets = document.version === 2 ? document.components.flatMap(item => item.type !== "placeholder" && item.pageFilters
        ? [[item.id, interactionKey(document, item.id), item.pageFilters] as const] : []) : []
    const filterKey = JSON.stringify(targets)
    const controls = [...new Map(targets.flatMap(([, , list]) => list.map(c => [c.id, c] as const))).values()]
    return { filterKey, controls, queries, showSource, linkedDetails, linkedTables, groups, tables, reads }
}

export function LiveWorkspaceComponents({
    document,
    saved,
    actionsEnabled = false,
    versionScope,
    sourceNames,
    editCount,
    commitBlock,
}: {
    document: WorkspaceDocument
    saved: StoredWorkspace | null
    actionsEnabled?: boolean
    versionScope?: VersionReadScope
    sourceNames: ReadonlyMap<string, string>
    editCount: { targetId: string | null; disabled: boolean; select: (id: string) => void }
    commitBlock?: CommitBlock
}) {
    const instance = useId()
    const bindings = useMemo(
        () => getWorkspaceBindings(document, saved, instance, versionScope),
        [document, saved, instance, versionScope],
    )
    const [page, setPage] = useState<WorkspaceState<WorkspaceQueryScope>>(() => ({ tables: new Map() }))
    const client = useQueryClient()
    useLayoutEffect(() => onWorkspaceResultsReset((owner, datasourceId) => {
        if (owner === client) setPage(previous => transition(document, bindings, previous, { type: "sourceReset", datasourceId }))
    }), [client, document, bindings])
    const applied = page.filters?.key === bindings.filterKey ? page.filters.values : defaultControlValues(bindings.controls)
    const { tables: tableStates } = page
    // Assistant state changes replace the save handler, but don't change the rendered table.
    // Keep the latest handler for user actions and still propagate editing availability.
    const latestCommit = useRef(commitBlock)
    useLayoutEffect(() => { latestCommit.current = commitBlock }, [commitBlock])
    const saveBlock = useCallback<CommitBlock>((block) => latestCommit.current?.(block), [])

    function updateTableState(id: string, change: Partial<TableState>) {
        setPage(previous => transition(document, bindings, previous, { type: "table", id, change }))
    }

    function renderBlock(component: BlockProps["component"]) {
        const tableId = component.type === "count" ? component.filtersFrom?.tableId : component.id
        const state = tableId ? currentTableState(bindings.tables, tableStates, tableId) : undefined
        const parentId = "rowsFrom" in component && component.rowsFrom ? component.rowsFrom.componentId : component.id
        const selection = currentTableState(bindings.tables, tableStates, parentId)?.selection
        const selectedRow = selection && selection.scope === bindings.reads.get(parentId) ? selection.params : undefined
        return (
            <WorkspaceBlock key={state?.key ?? component.id}
                document={document}
                component={component}
                bindings={bindings}
                enabledActionIds={!versionScope && actionsEnabled && component.type === "table" && document.version === 2
                    && (("form" in component && component.form) || document.actions?.some((action) => action.trigger.componentId === component.id))
                    ? saved?.enabledActionIds ?? noActions : undefined}
                sourceNames={sourceNames}
                filters={"pageFilters" in component && component.pageFilters ?
                    Object.fromEntries(component.pageFilters.flatMap(({ id }) => Object.hasOwn(applied, id) ? [[id, applied[id]]] : [])) : undefined}
                shared={state?.shared ?? noControls}
                tableQuery={component.type === "table" ? state?.query : undefined}
                offset={component.type === "table" ? state?.offset : undefined}
                rowSelection={selectedRow}
                selected={component.type === "count" && editCount.targetId === component.id}
                editDisabled={component.type === "count" && editCount.disabled}
                onEdit={component.type === "count" ? editCount.select : undefined}
                onTableChange={updateTableState}
                commitBlock={!versionScope && (component.type === "table" || component.type === "chart") && commitBlock ? saveBlock : undefined}
            />
        )
    }

    return (
        <div className="@container/blocks grid min-w-0 grid-cols-12 gap-4 pt-4 max-[880px]:pt-2">
            {bindings.controls.length > 0 && <section key={bindings.filterKey} aria-label="页面筛选"
                className="col-span-full min-w-0 rounded-lg border bg-card">
                <WorkspaceFilterControls controls={bindings.controls} applied={applied} page
                    onApply={values => setPage(previous => transition(document, bindings, previous,
                        { type: "filters", key: bindings.filterKey, values, previous: applied }))} />
            </section>}
            {Array.from(bindings.groups, ([tableId, group]) => (
                <section key={"filters:" + bindings.tables.get(tableId)?.key} aria-label={`${group.title}共享筛选`}
                    className="col-span-full min-w-0 rounded-lg border bg-card">
                    <h2 className="px-4 pt-3 text-label font-medium">{group.title} · 共享筛选</h2>
                    <WorkspaceFilterControls
                        controls={group.controls}
                        applied={currentTableState(bindings.tables, tableStates, tableId)?.shared ?? noControls}
                        shared
                        onApply={(shared) => updateTableState(tableId, { shared, offset: 0 })}
                    />
                </section>
            ))}
            <WorkspaceSections cells={workspaceCells(document)}>{({ component, span }) => {
                const related = bindings.linkedTables.get(component.id)?.children
                return <div key={component.id} className={`grid min-w-0 grid-cols-1 gap-3 ${span}`}>
                    {renderBlock(component)}
                    {related && document.components.filter(child => related.includes(child.id)).map(renderBlock)}
                </div>
            }}</WorkspaceSections>
        </div>
    )
}

type CommitBlock = (component: Extract<InteractiveDocument["components"][number], { type: "table" | "chart" }>) => void

type BlockProps = {
    document: WorkspaceDocument
    component: WorkspaceDocument["components"][number]
    bindings: ReturnType<typeof getWorkspaceBindings>
    link?: WorkspaceRuntimeParams["link"]
    onPoint?: (params: Point, label: string) => void
    enabledActionIds?: string[]
    sourceNames: ReadonlyMap<string, string>
    shared: Controls
    filters?: Controls
    offset?: number
    tableQuery?: TableState["query"]
    rowSelection?: RowSelection
    selected: boolean
    editDisabled: boolean
    onEdit?: (id: string) => void
    onTableChange: (id: string, update: Partial<TableState>) => void
    commitBlock?: CommitBlock
}

type OpenView = { document: WorkspaceDocument; filters: string; link?: Point; label?: string }

const WorkspaceBlock = memo(function WorkspaceBlock(props: BlockProps) {
    const { document, component, bindings, filters } = props
    const children = ownedBlocks(document, component.id)
    const view = subviewOf(children[0])
    const [opened, setOpened] = useState<OpenView>()
    const client = useQueryClient()
    const key = JSON.stringify(filters) ?? ""
    const source = component.type === "placeholder" ? undefined : bindings.queries.get(component.queryId)?.datasourceId
    useLayoutEffect(() => {
        if (opened) return onWorkspaceResultsReset((owner, id) => {
            if (owner === client && (!id || source === id)) setOpened(undefined)
        })
    }, [client, opened, source])
    if (opened && (opened.document !== document || opened.filters !== key)) setOpened(undefined)
    const active = opened?.document === document && opened.filters === key ? opened : undefined
    const live = bindings.reads.get(component.id)?.kind !== "version"
    const inspect = live && view?.event === "inspect" ? () => setOpened({ document, filters: key }) : undefined
    const point = live && view?.event === "point" ? (params: Point, label: string) =>
        setOpened({ document, filters: key, label, link: { ...params, controls: filters } }) : undefined
    return <>
        <InspectContext value={inspect}>
            <BlockView {...props} onPoint={point} />
        </InspectContext>

        {view && active && live && <Suspense fallback={<p role="status">正在打开明细…</p>}>
            <OwnedPanel view={view} label={active.label} close={() => setOpened(undefined)}>
                {children.map(child => <PrivateBlock key={child.id} component={child} parent={props}
                    link={active.link} filters={view.event === "inspect" ? filters : undefined} />)}
            </OwnedPanel>
        </Suspense>}
    </>
})

// Pagination, search and sorting live only for the lifetime of this child.
function PrivateBlock({ parent, component, link, filters }: Pick<BlockProps, "component" | "link" | "filters"> & {
    parent: BlockProps
}) {
    const [state, setState] = useState<Partial<TableState>>({})
    return <BlockView bindings={parent.bindings} document={parent.document} sourceNames={parent.sourceNames}
        component={component} shared={noControls} selected={false} editDisabled link={link} filters={filters}
        tableQuery={state.query} offset={state.offset}
        onTableChange={(_, update) => setState(prev => ({ ...prev, ...update, offset: update.query ? 0 : update.offset }))} />
}

function BlockView({
    document,
    component,
    bindings,
    link, onPoint,
    enabledActionIds,
    sourceNames,
    shared, filters,
    offset, tableQuery,
    rowSelection,
    selected,
    editDisabled,
    onEdit,
    onTableChange,
    commitBlock,
}: BlockProps) {
    if (component.type === "placeholder") return <blockRegistry.placeholder component={component} />

    const query = bindings.queries.get(component.queryId)
    const read = bindings.reads.get(component.id)
    if (!query || !read) return null
    const sourceName = sourceNames.get(query.datasourceId)
    const context = { document, scope: read, datasourceId: query.datasourceId, sourceName, filters }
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
                link={link}
                component={component}
                controls={controls}
                source={source}
                selected={selected}
                editDisabled={editDisabled}
                onEdit={onEdit && (() => onEdit(component.id))}
            />
        )
    }
    if (document.version === 1) {
        if (component.type === "chart") return null
        return <LegacyWorkspaceComponent context={context} component={component} query={query} source={source} />
    }
    if (component.type === "chart") {
        return <Suspense fallback={<p role="status" className="p-4 text-sm">正在加载图表…</p>}>
            <BoundChart link={link} onPoint={onPoint} commitChart={commitBlock} key={JSON.stringify(query)} context={context} component={component} query={query} source={source} />
        </Suspense>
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
                link={link}
                context={context}
                commitTable={commitBlock}
                component={component}
                enabledActionIds={enabledActionIds}
                query={query}
                source={source}
                sharedValues={filters ? { ...shared, ...filters } : shared}
                localControls={localControls ?? []}
                offset={offset ?? query.offset}
                tableQuery={tableQuery}
                onQuery={(next) => onTableChange(component.id, { query: next })}
                onPage={(nextOffset) => onTableChange(component.id, { offset: nextOffset })}
                parentTitle={parentId && document.components.find((item) => item.id === parentId)?.title}
                parent={parentId ? rowSelection : undefined}
                relatedRows={linked && {
                    keyField: linked.keyField,
                    keyType: linked.keyType,
                    selected: rowSelection?.key,
                    select: (params) => onTableChange(component.id, { selection: params && { scope: read, params } }),
                }}
                linkedDetail={detail && detailQuery && detailBinding ? { component: detail, query: detailQuery, context: { document, datasourceId: detailQuery.datasourceId, sourceName: sourceNames.get(detailQuery.datasourceId), scope: detailBinding } } : undefined}
            />
        )
    }
    if (component.type === "detail" && "rowFrom" in component && component.rowFrom) return null
    return <BoundQuery context={context} component={component} query={query} source={source} link={link} />
}
