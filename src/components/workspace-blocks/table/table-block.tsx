import { recordPresentation } from "@shared/schemas/workspace-blocks/record-view"
import { lazy, Suspense } from "react"
import { recordPage } from "../records/record-page"
import { useMemo, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Sheet, SheetClose, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import type { WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { WorkspaceFilterControls } from "../shared/filter-controls"
import { fieldLabels, outputFilterOptions, tableControlLabels } from "../shared/control-values"
import { CloseOnEdit } from "../shared/edit-target"
import { TableQueryContent, type TableResult } from "./table-query-content"
import { WorkspaceComponentTitle, WorkspaceQueryDescription, WorkspaceReadError } from "../shared/query-content"
import type { QueryBlockProps } from "../shared/types"
import { WorkspacePagination } from "./table-pagination"
import { recordKey } from "./record-key"
import { RowActions, type RelatedRows } from "./table-row-actions"
import { WorkspaceTable } from "./table-view"
import { tableDecisions, type DisplayPage } from "./cells/display-page"
import { useTableLayout } from "./columns"
import { applyViewColumns } from "./views"
import { TableHeaderTools } from "./table-header-tools"
import { BlockViewport } from "../shared/block-viewport"
import { usePageSelection } from "./selection/page-selection"
import type { useTableState } from "./use-table-state"

const rawPage: DisplayPage = new Map()
const RecordPresentation = lazy(() => import("../records/record-view"))

type RowButton = (row: WorkspaceQueryRow) => ReactNode
type Detail = { title: string; keyField: string; render: (key: string | number) => ReactNode }
export type TablePageActions = { rows: WorkspaceQueryRow[]; selected: number[]; visibleFields: string[]; fullPage: boolean }
type Toolbar = (page: TablePageActions) => ReactNode

export type TableBlockProps = QueryBlockProps<"table"> & {
    result: TableResult
    displayed: WorkspaceRuntimeParams
    state: ReturnType<typeof useTableState>
    pagination?: { total?: number; totalFailed?: boolean; onRetryTotal?: () => void; failed: boolean; loaded?: number; continuous?: number }
    detail?: Detail
    relatedRows?: RelatedRows
    parent?: WorkspaceRuntimeParams["parent"]
    parentTitle?: string
    parentKeyTransformed?: boolean
    toolbar?: Toolbar
    exportControl?: Toolbar
    formActions?: (page: TablePageActions & { allowRowEdit: boolean },
        render: (tools?: ReactNode, editRow?: RowButton) => ReactNode) => ReactNode
    storageKey?: string
    savedRevision?: number
    selectionScope?: { key: string; revision: number }
    commitTable?: (component: QueryBlockProps<"table">["component"]) => void
    rowActions?: { keyField?: string; render: (rows: (button?: RowButton) => ReactNode, hideKey: boolean) => ReactNode }
}

function useTablePresentation(props: TableBlockProps) {
    const { component, query, result, state, storageKey, savedRevision } = props
    // Keep the same table controls across layout edits, but show the edited business view immediately.
    const viewKey = JSON.stringify(component.recordView)
    const [tableFor, setTableFor] = useState<string>()
    if (tableFor !== undefined && tableFor !== viewKey) setTableFor(undefined)
    const asTable = tableFor !== undefined && tableFor === viewKey
    const setAsTable = (enabled: boolean) => setTableFor(enabled ? viewKey : undefined)
    const recordView = !asTable ? component.recordView : undefined
    const view = state.activeView
    const { rows } = result
    // Only a save of the same page can keep its empty viewport. Switching the parent
    // record or losing access still tears down the old table immediately.
    const pageKey = JSON.stringify(props.displayed)
    const [viewport, setViewport] = useState<{
        storageKey: string; revision: number; pageKey: string; defaultHidden?: string[]
    }>()
    const rechecking = result.status === "loading" && !result.retained && !rows.length &&
        viewport && viewport.storageKey === storageKey && viewport.pageKey === pageKey && savedRevision === viewport.revision + 1
    const defaultHidden = rechecking ? viewport.defaultHidden : result.defaultHidden
    const defaults = useMemo(() => {
        const config = applyViewColumns(component.columns, view)
        if (view || !defaultHidden?.length) return config
        return query.fields.map(field => {
            const column = config?.find(c => c.field === field) ?? { field }
            return column.hidden === undefined && defaultHidden.includes(field) ? { ...column, hidden: true } : column
        })
    }, [component.columns, view, defaultHidden, query.fields])
    const layout = useTableLayout(query.fields, defaults, view ? undefined : storageKey, view?.name)
    const table = !recordView && layout.visible.length > 0
    const keepViewport = table && !!rechecking
    if (table && storageKey && savedRevision !== undefined && rows.length && (result.retained || result.status === "ready")) {
        if (viewport?.storageKey !== storageKey || viewport.revision !== savedRevision ||
            viewport.pageKey !== pageKey || viewport.defaultHidden !== defaultHidden) {
            setViewport({ storageKey, revision: savedRevision, pageKey, defaultHidden })
        }
    } else if (viewport && !keepViewport) setViewport(undefined)
    const history = !!result.history
    const decisions = component.transforms?.length ? tableDecisions(component, result) : rawPage
    const copyReady = !history && result.status === "ready" && !result.pending && !result.retained
    // Resolve against the user's current columns. Switching back restores the independent table layout.
    const { displayedColumns, fullPage, allowPageOrder, allowRowEdit } = useMemo(() => {
        const byField = new Map(layout.visible.map(column => [column.field, column]))
        const page = recordPresentation(recordView, [...byField.keys()])
        return { ...page, displayedColumns: recordView ? page.fields.map(field => byField.get(field)!) : layout.visible }
    }, [recordView, layout.visible])
    // Raw values behind display scripts never prefill an editor or an export.
    const visibleFields = displayedColumns.filter(column => !decisions.has(column.field)).map(column => column.field)
    // Subsets and collapsed branches must never submit a hidden selection or export unrelated rows.
    const selection = usePageSelection({
        columns: displayedColumns, fields: query.fields, rows: result.rows, decisions,
    }, copyReady && fullPage, allowPageOrder, fullPage ? props.selectionScope : undefined)
    const openFilter = useRef<(field: string) => void>(null)
    const hints = outputFilterOptions(query, result.filterOptions)
    const search = {
        fields: displayedColumns.map(c => c.field).filter(field => !result.disabledFields?.filter.includes(field)),
        columns: layout.columns.map(c => ({ ...c, filter: hints.get(c.field), labels: fieldLabels(c.field, rows, decisions) })),
        fixedCount: state.applied, value: state.options, onChange: state.apply, openFilter,
    }
    return { asTable, setAsTable, recordView, pageKey, keepViewport, layout, history, decisions, search,
        copyReady, fullPage, selection, orderedPage: allowPageOrder, displayedColumns, visibleFields, allowRowEdit }
}

function useRowDetail({ detail, displayed, result }: TableBlockProps, orderedPage: boolean) {
    const [selectedDetail, setSelectedDetail] = useState<{ key: string | number; scope: string } | null>(null)
    const scope = JSON.stringify([detail?.keyField, displayed.link])
    const rowKey = selectedDetail?.scope === scope && detail && !result.failure &&
        (result.status === "ready" || result.retained) &&
        result.rows.some(row => recordKey(row, detail.keyField) === selectedDetail.key) ? selectedDetail.key : null
    if (selectedDetail && rowKey === null) setSelectedDetail(null)
    const setRowKey = (key: string | number | null) => setSelectedDetail(key === null ? null : { key, scope })
    const detailTrigger = useRef<HTMLButtonElement>(null)
    // Only navigate by query order when it matches the complete visible page.
    const detailKeys = detail && orderedPage
        ? result.rows.map((row) => recordKey(row, detail.keyField)).filter((key) => key !== undefined) : []
    const index = rowKey === null ? -1 : detailKeys.indexOf(rowKey)
    function onDetail(key: string | number, trigger: HTMLButtonElement) {
        detailTrigger.current = trigger
        setRowKey(key)
    }
    return { rowKey, setRowKey, detailTrigger, detailKeys, index, onDetail }
}

function RowDetailSheet({ detail, result, selection }: {
    detail: Detail
    result: TableResult
    selection: ReturnType<typeof useRowDetail>
}) {
    const { rowKey, setRowKey, detailTrigger, detailKeys, index } = selection
    return (
        <Sheet open={rowKey !== null} onOpenChange={(open) => { if (!open) setRowKey(null) }}>
            <SheetContent showCloseButton={false} finalFocus={detailTrigger} className="w-full gap-0 overflow-y-auto sm:max-w-md">
                <SheetHeader className="flex-row items-center justify-between gap-2 border-b">
                    <SheetTitle className="min-w-0 wrap-break-word">{detail.title}</SheetTitle>
                    <SheetClose render={<Button type="button" variant="ghost" size="sm" />}>关闭详情</SheetClose>
                </SheetHeader>
                {index >= 0 && detailKeys.length > 1 && (
                    <div className="flex items-center justify-between border-b px-4 py-2">
                        <Button variant="outline" size="sm" disabled={!index || result.pending || result.retained}
                            onClick={() => setRowKey(detailKeys[index - 1]!)}>上一条</Button>
                        <span aria-live="polite" className="text-xs text-muted-foreground">本页 {index + 1} / {detailKeys.length}</span>
                        <Button variant="outline" size="sm" disabled={index + 1 >= detailKeys.length || result.pending || result.retained}
                            onClick={() => setRowKey(detailKeys[index + 1]!)}>下一条</Button>
                    </div>
                )}
                {rowKey !== null && <CloseOnEdit close={() => setRowKey(null)}>{detail.render(rowKey)}</CloseOnEdit>}
            </SheetContent>
        </Sheet>
    )
}

function TablePage({ block, presentation, button, editRow, onDetail }: {
    block: TableBlockProps
    presentation: ReturnType<typeof useTablePresentation>
    button?: RowButton
    editRow?: RowButton
    onDetail: ReturnType<typeof useRowDetail>["onDetail"]
}) {
    const { component, query, result, state, relatedRows, detail, rowActions, displayed } = block
    const { controls = {}, offset = 0, orderBy, table } = displayed
    const { layout, history, decisions, copyReady, fullPage, recordView, selection } = presentation
    // Keep the action providers mounted when a filter disables the action column.
    const keyField = relatedRows?.keyField ?? detail?.keyField ?? rowActions?.keyField ?? (editRow && component.form?.keyField)

    const rowAction: RowButton | undefined = keyField ? (row) => (
        <RowActions
            row={row}
            component={component}
            hideKey={history || !presentation.visibleFields.includes(keyField)}
            relatedRows={relatedRows}
            controls={controls}
            detailField={detail?.keyField}
            onDetail={onDetail}
        >
            {editRow?.(row)}
            {button?.(row)}
        </RowActions>
    ) : undefined
    return (
        <TableQueryContent result={result} offset={state.params.offset} limit={state.options?.pageSize ?? query.limit}
            keepViewport={presentation.keepViewport}>
            {(rows) => !layout.visible.length ? <p className="p-4 text-sm text-muted-foreground">没有显示的列，请在列设置中选择字段。</p> : recordView ? (
                <Suspense fallback={<p role="status" className="p-4 text-sm">正在打开视图…</p>}>
                    <RecordPresentation view={recordView} retained={result.retained}
                        page={recordPage(result.rows, query, presentation.displayedColumns, decisions)}
                        partial={offset > 0 || result.hasMore}
                        selection={fullPage && !history ? i => selection.cell(i, selection.checked.has(i)) : undefined}
                        actions={rowAction && (i => rowAction(result.rows[i]!))} />
                </Suspense>
            ) : (
                <WorkspaceTable
                    fields={query.fields}
                    scripts={result.columnScripts}
                    search={presentation.search}
                    disabledSorts={result.disabledFields?.sort}
                    columns={component.columns}
                    layout={layout}
                    leadingHeader={history ? undefined : selection.header}
                    leadingCell={history ? undefined : selection.cell}
                    checked={history ? undefined : selection.checked}
                    decisions={decisions}
                    transforms={component.transforms}
                    history={history}
                    rows={rows}
                    retained={result.retained}
                    busy={result.pending}
                    pageKey={presentation.pageKey}
                    copyReady={copyReady}
                    orderBy={orderBy ?? query.orderBy}
                    sortOrders={table?.sorts ?? (orderBy ? undefined : result.defaultSorts)}
                    onSort={(order, additive) => state.onSort(order, additive, result.defaultSorts)}
                    rowKeyField={keyField}
                    selectedKey={relatedRows?.selected}
                    rowAction={rowAction}
                />
            )}
        </TableQueryContent>
    )
}

export function TableBlock(props: TableBlockProps) {
    const { component, query, source, result, state, parent, parentTitle, detail, rowActions } = props
    const { offset = 0, table } = props.displayed
    const presentation = useTablePresentation(props)
    const { asTable, setAsTable, fullPage, layout, decisions, selection, copyReady, orderedPage } = presentation
    const detailSelection = useRowDetail(props, orderedPage)

    if (component.rowsFrom && !parent) {
        return (
            <section aria-label={component.title} className="min-w-0 rounded-lg border bg-card">
                <div className="flex flex-wrap items-center gap-2 border-b p-4 max-[880px]:px-3 max-[880px]:py-2">
                    <WorkspaceComponentTitle title={component.title} source={source} />
                    <WorkspaceQueryDescription query={query} />
                    {result.transformControl}
                </div>
                <p role="status" className="p-5 text-sm text-muted-foreground wrap-anywhere">
                    请先在「{parentTitle}」中选择一行，点击「查看关联」。
                </p>
            </section>
        )
    }

    const { history, visibleFields, allowRowEdit } = presentation
    const page = {
        fullPage, rows: fullPage ? result.rows : [], selected: selection.selected, visibleFields,
        allowRowEdit,
    }
    function renderTable(tools?: ReactNode, editRow?: RowButton) {
        function renderRows(button?: RowButton) {
            return <TablePage block={props} presentation={presentation} button={button} editRow={editRow} onDetail={detailSelection.onDetail} />
        }
        return <BlockViewport kind="表格" title={component.title}>
            {(fullscreen) => <>
                <TableHeaderTools {...props} page={page} formTools={tools} layout={layout} search={presentation.search} fullscreen={<>
                    {component.recordView && <Button size="sm" variant="outline" onClick={() => setAsTable(!asTable)}>
                        {asTable ? "返回业务视图" : "切换为表格"}
                    </Button>}
                    {fullscreen}
                </>} />
                {result.queryControls}
                {state.localControls.length > 0 && (
                    <WorkspaceFilterControls controls={state.localControls} applied={state.local} onApply={state.onApply}
                        filterOptions={result.filterOptions} controlLabels={tableControlLabels(component.controls, query, result.filterOptions, result.rows, decisions)} />
                )}
                {rowActions ? rowActions.render(renderRows, !!rowActions.keyField && !visibleFields.includes(rowActions.keyField)) : renderRows()}
                {copyReady && selection.bar}
                {props.pagination && (!parent || result.retained || (!result.pending && (result.status === "ready" || result.status === "error"))) && (
                    <WorkspacePagination
                        {...props.pagination}
                        offset={offset}
                        limit={table?.pageSize ?? query.limit}
                        defaultLimit={query.limit}
                        onLimit={(size) => state.apply({ ...state.options, pageSize: size === query.limit ? undefined : size })}
                        count={result.rows.length}
                        hasMore={result.hasMore}
                        pending={result.pending || result.retained}
                        onPage={state.onPage}
                    />
                )}
                {result.retained && <WorkspaceReadError result={result} retained />}
                {detail && <RowDetailSheet detail={detail} result={result} selection={detailSelection} />}
            </>}
        </BlockViewport>
    }
    return props.formActions && !history ? props.formActions(page, renderTable) : renderTable()
}
