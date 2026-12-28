import { useDraftLog } from "../draft-log"
import { BlockBoundary } from "./block-boundary"
import { useQueryClient } from "@tanstack/react-query"
import { onWorkspaceResultsReset } from "../../queries"
import { WorkspaceSections } from "@/components/workspace-blocks/container/workspace-sections"
import { lazy, Suspense } from "react"
import { BlockIssue } from "@/components/workspace-blocks/shared/block-status"
import type { VersionReadScope, WorkspaceQueryScope } from "./use-workspace-component"
import { memo, useId, useLayoutEffect, useMemo, useState } from "react"
import { useEventCallback } from "@/components/ui/use-event-callback"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import { ownedBlocks, subviewOf } from "@shared/workspace-subviews"
import { getWorkspaceBindings } from "./workspace-bindings"
import { serverToday } from "@/services/api/server-calendar"
import { EditTargetContext, InspectContext, WorkspaceDayContext, type EditTarget } from "@/components/workspace-blocks/container/panel-context"
import { CloseOnEdit } from "@/components/workspace-blocks/shared/edit-target"
import { type WorkspaceDocument, type WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import { blockRegistry } from "@/components/workspace-blocks/registry"
import { WorkspaceFilterControls } from "@/components/workspace-blocks/shared/filter-controls"
import { pageControlDictionaries, type Controls } from "@/components/workspace-blocks/shared/control-values"
import { workspaceCells } from "../workspace-grid"
import { currentTableState, transition, type RowSelection, type TableState as State, type WorkspaceState } from "./workspace-events"
import { BoundTable } from "./bound-table"
import { StandaloneRecord } from "../database/record-actions"
import { appliedPageFilters } from "./workspace-filter-state"
import { PageFilterOutputContext, type PageFilterOutputs } from "./page-filter-outputs"
import { BoundCount, BoundQuery } from "./bound-query"

const OwnedPanel = lazy(() => import("./owned-panel"))
const BoundChart = lazy(() => import("./bound-chart"))
const BoundApi = lazy(() => import("./bound-api"))

type Point = NonNullable<WorkspaceRuntimeParams["link"]>
type TableState = State<WorkspaceQueryScope>
const noActions: string[] = []

function useWorkspacePage(document: WorkspaceDocument, saved: StoredWorkspace | null, versionScope?: VersionReadScope) {
    const instance = useId()
    const { id, baseline } = useDraftLog()
    const bindings = useMemo(
        () => getWorkspaceBindings(document, saved, instance, versionScope, { id, baseline }),
        [document, saved, instance, versionScope, id, baseline],
    )
    const [page, setPage] = useState<WorkspaceState<WorkspaceQueryScope>>(() => ({ tables: new Map() }))
    const client = useQueryClient()
    useLayoutEffect(() => onWorkspaceResultsReset((owner, datasourceId) => {
        if (owner === client) setPage(previous => transition(document, bindings, previous, { type: "sourceReset", datasourceId }))
    }), [client, document, bindings])
    const applied = useMemo(() => appliedPageFilters(bindings, page.filters), [bindings, page.filters])
    // A local table event must not give every other filter receiver a new props object.
    const filtersById = useMemo(() => {
        const result = new Map<string, Controls>()
        for (const component of document.components) {
            if (!("pageFilters" in component) || !component.pageFilters) continue
            result.set(component.id, Object.fromEntries(component.pageFilters.flatMap(({ id }) =>
                Object.hasOwn(applied, id) ? [[id, applied[id]]] : [])))
        }
        return result
    }, [document.components, applied])
    const { tables: tableStates } = page

    function updateTableState(id: string, change: Partial<TableState>) {
        setPage(previous => transition(document, bindings, previous, { type: "table", id, change }))
    }

    function applyFilters(values: Controls) {
        setPage(previous => transition(document, bindings, previous,
            { type: "filters", keys: bindings.filterKeys, values, previous: applied }))
    }

    return { bindings, applied, filtersById, tableStates, updateTableState, applyFilters }
}

export function LiveWorkspaceComponents({
    document,
    saved,
    actionsEnabled = false,
    tableExportsEnabled = false,
    versionScope,
    sourceNames,
    editTarget,
    commitBlock,
}: {
    document: WorkspaceDocument
    saved: StoredWorkspace | null
    actionsEnabled?: boolean
    tableExportsEnabled?: boolean
    versionScope?: VersionReadScope
    sourceNames: ReadonlyMap<string, string>
    editTarget?: EditTarget
    commitBlock?: CommitBlock
}) {
    const { bindings, applied, filtersById, tableStates, updateTableState, applyFilters } = useWorkspacePage(document, saved, versionScope)
    const [pageOutputs, setPageOutputs] = useState<PageFilterOutputs>(() => new Map())
    // Assistant state changes replace the save handler, but don't change the rendered table.
    // Keep the latest handler for user actions and still propagate editing availability.
    const saveBlock = useEventCallback((block: Parameters<CommitBlock>[0]) => commitBlock?.(block))

    function renderBlock(component: BlockProps["component"]) {
        const state = currentTableState(bindings.tables, tableStates, component.id)
        const standalone = component.type === "table" && component.form?.standalone
        const target = standalone && bindings.queries.get(component.queryId)
        const blockKey = target
            ? JSON.stringify([saved?.id, component.id, target.datasourceId, target.table, component.form])
            : state?.key ?? component.id
        const parentId = "rowsFrom" in component && component.rowsFrom ? component.rowsFrom.componentId : component.id
        const selection = currentTableState(bindings.tables, tableStates, parentId)?.selection
        const selectedRow = selection && selection.scope === bindings.reads.get(parentId) ? selection.params : undefined
        return (
            <BlockBoundary key={blockKey} componentId={component.id} workspace={saved} document={document}>
                <WorkspaceBlock
                    document={document}
                    component={component}
                    bindings={bindings}
                    standaloneSaved={!!standalone && !versionScope && saved?.document === document}
                    tableExportsEnabled={!versionScope && tableExportsEnabled && saved?.document === document}
                    enabledActionIds={!versionScope && actionsEnabled && component.type === "table"
                        && (("form" in component && component.form) || document.actions?.some((action) => action.trigger.componentId === component.id))
                        ? saved?.enabledActionIds ?? noActions : undefined}
                    sourceNames={sourceNames}
                    filters={filtersById.get(component.id)}
                    tableQuery={component.type === "table" ? state?.query : undefined}
                    offset={component.type === "table" ? state?.offset : undefined}
                    rowSelection={selectedRow}
                    onTableChange={updateTableState}
                    commitBlock={!versionScope && (component.type === "table" || component.type === "chart") && commitBlock ? saveBlock : undefined}
                />
            </BlockBoundary>
        )
    }

    return (
        <WorkspaceDayContext value={serverToday}>
        <EditTargetContext value={versionScope ? undefined : editTarget}>
        <PageFilterOutputContext value={setPageOutputs}>
        <div className="@container/blocks grid min-w-0 grid-cols-12 gap-4 pt-4 max-[880px]:pt-2">
            {bindings.controls.length > 0 && <section aria-label="页面筛选"
                className="col-span-full min-w-0 rounded-lg border bg-card">
                <WorkspaceFilterControls controls={bindings.controls} applied={applied} page controlKeys={bindings.filterKeys}
                    dictionaries={pageControlDictionaries(document, bindings.hidden, pageOutputs)} onApply={applyFilters} />
            </section>}
            <WorkspaceSections cells={workspaceCells(document)}>{({ component, span }) => {
                const related = bindings.linkedTables.get(component.id)?.children
                return <div key={component.id} className={`grid min-w-0 grid-cols-1 gap-3 ${span}`}>
                    {renderBlock(component)}
                    {related && document.components.filter(child => related.includes(child.id)).map(renderBlock)}
                </div>
            }}</WorkspaceSections>
        </div>
        </PageFilterOutputContext>
        </EditTargetContext>
        </WorkspaceDayContext>
    )
}

type CommitBlock = (component: Extract<WorkspaceDocument["components"][number], { type: "table" | "chart" }>) => void

type BlockProps = {
    document: WorkspaceDocument
    component: WorkspaceDocument["components"][number]
    bindings: ReturnType<typeof getWorkspaceBindings>
    link?: WorkspaceRuntimeParams["link"]
    onPoint?: (params: Point, label: string) => void
    enabledActionIds?: string[]
    standaloneSaved?: boolean
    tableExportsEnabled: boolean
    sourceNames: ReadonlyMap<string, string>
    filters?: Controls
    offset?: number
    tableQuery?: TableState["query"]
    rowSelection?: RowSelection
    onTableChange: (id: string, update: Partial<TableState>) => void
    commitBlock?: CommitBlock
}

type OpenView = { document: WorkspaceDocument; filters: string; link?: Point; label?: string }

const WorkspaceBlock = memo(function WorkspaceBlock(props: BlockProps) {
    const { document, component, bindings, filters } = props
    const children = ownedBlocks(document, component.id).filter(child => !bindings.hidden.has(child.id))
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
                <CloseOnEdit close={() => setOpened(undefined)}>
                {children.map(child => <PrivateBlock key={child.id} component={child} parent={props}
                    link={active.link} filters={view.event === "inspect" ? filters : undefined} />)}
                </CloseOnEdit>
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
        component={component} link={link} filters={filters} tableExportsEnabled={parent.tableExportsEnabled}
        tableQuery={state.query} offset={state.offset}
        onTableChange={(_, update) => setState(prev => ({ ...prev, ...update, offset: update.query ? 0 : update.offset }))} />
}

function linkedDetail(bindings: BlockProps["bindings"], componentId: string, document: WorkspaceDocument,
    sourceNames: BlockProps["sourceNames"]) {
    const detail = bindings.linkedDetails.get(componentId)
    const detailQuery = detail && bindings.queries.get(detail.queryId)
    const detailBinding = detail && bindings.reads.get(detail.id)
    if (!detail || !detailQuery || !detailBinding) return
    return {
        component: detail,
        query: detailQuery,
        context: {
            document,
            datasourceId: detailQuery.datasourceId,
            sourceName: sourceNames.get(detailQuery.datasourceId),
            scope: detailBinding,
        },
    }
}

function BlockView(props: BlockProps) {
    const { document, component, bindings, link, sourceNames, filters } = props
    if (component.type === "placeholder") return <blockRegistry.placeholder component={component} />

    const query = bindings.queries.get(component.queryId)
    const read = bindings.reads.get(component.id)
    if (!query || !read) return null
    const sourceName = sourceNames.get(query.datasourceId)
    const context = { document, scope: read, datasourceId: query.datasourceId, sourceName, filters }
    const source = component.type === "table" || component.type === "chart"
        ? [sourceName, query.table].filter(Boolean).join(" · ")
        : bindings.showSource ? sourceName : undefined
    if (query.api) {
        if (component.type === "count") return null
        return <Suspense fallback={<><BlockIssue status="loading" /><p role="status" className="p-4 text-sm">正在加载接口…</p></>}>
            <BoundApi key={JSON.stringify([component.id, query, read.kind === "version" && read.version])} context={context} component={component}
                query={query} source={sourceName} />
        </Suspense>
    }
    if (component.type === "count") {
        return (
            <BoundCount
                context={context}
                link={link}
                component={component}
                source={source}
            />
        )
    }
    if (component.type === "chart") {
        return <Suspense fallback={<><BlockIssue status="loading" /><p role="status" className="p-4 text-sm">正在加载图表…</p></>}>
            <BoundChart link={link} onPoint={props.onPoint} commitChart={props.commitBlock} key={JSON.stringify(query)} context={context} component={component} query={query} source={source} />
        </Suspense>
    }
    if (component.type === "table") {
        const { enabledActionIds, offset, rowSelection, tableQuery, onTableChange, commitBlock } = props
        if (component.form?.standalone) {
            const binding = props.standaloneSaved && read.kind === "saved"
                ? { workspace: read.version, componentId: component.id, datasourceId: query.datasourceId } : undefined
            return <StandaloneRecord config={component.form} binding={binding}
                title={component.title} source={source} ready={!!enabledActionIds} />
        }
        const linked = bindings.linkedTables.get(component.id)
        const parentId = "rowsFrom" in component ? component.rowsFrom?.componentId : undefined
        return (
            <BoundTable
                link={link}
                context={context}
                commitTable={commitBlock}
                component={component}
                enabledActionIds={enabledActionIds}
                tableExportsEnabled={props.tableExportsEnabled}
                query={query}
                source={source}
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
                linkedDetail={linkedDetail(bindings, component.id, document, sourceNames)}
            />
        )
    }
    if (component.type === "detail" && "rowFrom" in component && component.rowFrom) return null
    return <BoundQuery context={context} component={component} query={query} source={source} link={link} />
}
