import { useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Sheet, SheetClose, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import type { WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { WorkspaceFilterControls } from "../shared/filter-controls"
import { TableQueryContent, type TableResult } from "./table-query-content"
import { WorkspaceComponentTitle, WorkspaceReadError } from "../shared/query-content"
import type { QueryBlockProps } from "../shared/types"
import { WorkspacePagination } from "./table-pagination"
import { recordKey } from "./record-key"
import { RowActions, type RelatedRows } from "./table-row-actions"
import { WorkspaceTable } from "./table-view"
import { displayPage, tableDecisions } from "./cells/display-page"
import type { DisplayFormulaTools } from "./columns/display-formula-types"
import { useTableLayout } from "./columns"
import { applyViewColumns } from "./views"
import { TableHeaderTools } from "./table-header-tools"
import { BlockViewport } from "../shared/block-viewport"
import { usePageSelection } from "./selection/page-selection"
import type { useTableState } from "./use-table-state"

type RowButton = (row: WorkspaceQueryRow) => ReactNode
type Detail = { title: string; keyField: string; render: (key: string | number) => ReactNode }

export type TableBlockProps = QueryBlockProps<"table"> & {
    result: TableResult
    displayed: WorkspaceRuntimeParams
    state: ReturnType<typeof useTableState>
    pagination: { total?: number; totalFailed: boolean; onRetryTotal: () => void; failed: boolean }
    detail?: Detail
    relatedRows?: RelatedRows
    parent?: WorkspaceRuntimeParams["parent"]
    parentTitle?: string
    parentKeyTransformed?: boolean
    toolbar?: (page: { rows: WorkspaceQueryRow[]; selected: number[]; visibleFields: string[] }) => ReactNode
    storageKey?: string
    formula?: DisplayFormulaTools
    commitTable?: (component: QueryBlockProps<"table">["component"]) => void
    rowActions?: { keyField: string; render: (rows: (button: RowButton) => ReactNode) => ReactNode }
}

export function TableBlock(props: TableBlockProps) {
    const { component, query, source, result, state, relatedRows, parent, parentTitle, detail, rowActions,
        storageKey } = props
    const view = state.activeView
    const layout = useTableLayout(query.fields, applyViewColumns(component.columns, view), view ? undefined : storageKey, view?.name)
    const history = result.versionDisplay !== undefined
    // Local visibility must not change how much budget is available to another column.
    const decisions = tableDecisions(displayPage(layout.columns, result.rows, query.lookup, result.versionDisplay, query.fields), component, result)
    const copyReady = !history && result.status === "ready" && !result.pending && !result.retained
    const selection = usePageSelection({
        columns: layout.visible, fields: query.fields, lookup: query.lookup, rows: result.rows, decisions,
    }, copyReady)
    const [rowKey, setRowKey] = useState<string | number | null>(null)
    const detailTrigger = useRef<HTMLButtonElement>(null)
    const { controls = {}, offset = 0, orderBy, table } = props.displayed
    const detailKeys = detail ? result.rows.map((row) => recordKey(row, detail.keyField)).filter((key) => key !== undefined) : []
    const index = rowKey === null ? -1 : detailKeys.indexOf(rowKey)
    // Keep the action providers mounted when a filter disables the action column.
    const keyField = relatedRows?.keyField ?? detail?.keyField ?? (table ? undefined : rowActions?.keyField)

    if (component.rowsFrom && !parent) {
        return (
            <section aria-label={component.title} className="min-w-0 rounded-lg border bg-card">
                <div className="flex flex-wrap items-center gap-2 border-b p-4 max-[880px]:px-3 max-[880px]:py-2">
                    <WorkspaceComponentTitle title={component.title} source={source} query={query} />
                    {result.transformControl}
                </div>
                <p role="status" className="p-5 text-sm text-muted-foreground wrap-anywhere">
                    请先在「{parentTitle}」中选择一行，点击「查看关联」。
                </p>
            </section>
        )
    }

    function renderRows(button?: RowButton) {
        return (
            <TableQueryContent result={result} offset={state.params.offset} limit={state.options?.pageSize ?? query.limit}>
                {() => (
                    <WorkspaceTable
                        lookup={query.lookup}
                        fields={query.fields}
                        columns={component.columns}
                        layout={layout}
                        leadingHeader={history ? undefined : selection.header}
                        leadingCell={history ? undefined : selection.cell}
                        decisions={decisions}
                        transforms={component.transforms}
                        history={history}
                        rows={result.rows}
                        retained={result.retained}
                        busy={result.pending}
                        pageKey={JSON.stringify(props.displayed)}
                        copyReady={copyReady}
                        orderBy={orderBy ?? query.orderBy}
                        sortOrders={table?.sorts}
                        onSort={state.onSort}
                        rowKeyField={keyField}
                        selectedKey={relatedRows?.selected}
                        rowAction={keyField ? (row) => (
                            <RowActions
                                row={row}
                                transforms={component.transforms}
                                relatedRows={relatedRows}
                                controls={controls}
                                detailField={detail?.keyField}
                                onDetail={(key, trigger) => {
                                    detailTrigger.current = trigger
                                    setRowKey(key)
                                }}
                            >
                                {!table && button?.(row)}
                            </RowActions>
                        ) : undefined}
                    />
                )}
            </TableQueryContent>
        )
    }

    return (
        <BlockViewport kind="表格" title={component.title}>
            {(fullscreen) => <>
                <TableHeaderTools {...props} layout={layout} decisions={decisions} selection={selection} fullscreen={fullscreen} />
                {state.localControls.length > 0 && (
                    <WorkspaceFilterControls controls={state.localControls} applied={state.local} onApply={state.onApply} />
                )}
                {rowActions ? rowActions.render(renderRows) : renderRows()}
                {copyReady && selection.bar}
                {(!parent || result.retained || (!result.pending && (result.status === "ready" || result.status === "error"))) && (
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
                {detail && (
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
                            {rowKey !== null && detail.render(rowKey)}
                        </SheetContent>
                    </Sheet>
                )}
            </>}
        </BlockViewport>
    )
}
