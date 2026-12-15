import { derivedColumns, derivedRows } from "./computed"
import { TableSummaryBar } from "./summary"
import type { TableSummary } from "@shared/schemas/table-query"
import type { BlockResult } from "../shared/types"
import { useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Sheet, SheetClose, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import type { WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { WorkspaceFilterControls } from "../shared/filter-controls"
import { WorkspaceComponentTitle, WorkspaceQueryContent } from "../shared/query-content"
import type { QueryBlockProps } from "../shared/types"
import { WorkspacePagination } from "./table-pagination"
import { recordKey } from "./record-key"
import { RowActions, type RelatedRows } from "./table-row-actions"
import { WorkspaceTable } from "./table-view"
import { useTableLayout } from "./columns"
import { applyViewColumns } from "./views"
import { TableHeaderTools } from "./table-header-tools"
import { TableViewport } from "./table-viewport"
import { usePageSelection } from "./selection/page-selection"
import type { useTableState } from "./use-table-state"

type RowButton = (row: WorkspaceQueryRow) => ReactNode
type Detail = { title: string; keyField: string; render: (key: string | number) => ReactNode }

export type TableBlockProps = QueryBlockProps<"table"> & {
    state: ReturnType<typeof useTableState>
    detail?: Detail
    relatedRows?: RelatedRows
    parent?: WorkspaceRuntimeParams["parent"]
    parentTitle?: string
    toolbar?: (page: { rows: WorkspaceQueryRow[]; selected: number[]; visibleFields: string[] }) => ReactNode
    storageKey?: string
    summary?: TableSummary
    onSummary: (next?: TableSummary) => void
    totals?: BlockResult
    commitTable?: (component: QueryBlockProps<"table">["component"]) => void
    rowActions?: { keyField: string; render: (rows: (button: RowButton) => ReactNode) => ReactNode }
}

export function TableBlock(props: TableBlockProps) {
    const { component, query, source, result, state, relatedRows, parent, parentTitle, detail, rowActions,
        storageKey, summary, onSummary, totals } = props
    const view = state.activeView
    const computed = derivedColumns(component.computed)
    const displayed = [...query.fields, ...computed.map((item) => item.field)]
    const columns = new Map(computed.map((item) => [item.field, item]))
    for (const item of component.columns ?? []) columns.set(item.field, { ...columns.get(item.field), ...item })
    const layout = useTableLayout(displayed, applyViewColumns([...columns.values()], view), view ? undefined : storageKey, view?.name)
    const displayedRows = derivedRows(result.rows, component.computed)
    const selection = usePageSelection(result.rows, result.status === "ready" && !result.pending, {
        columns: layout.visible, fields: query.fields, lookup: query.lookup, displayedRows,
    })
    const [rowKey, setRowKey] = useState<string | number | null>(null)
    const detailTrigger = useRef<HTMLButtonElement>(null)
    const { controls, offset, orderBy } = state.params
    const detailKeys = detail ? result.rows.map((row) => recordKey(row, detail.keyField)).filter((key) => key !== undefined) : []
    const index = rowKey === null ? -1 : detailKeys.indexOf(rowKey)
    const keyField = relatedRows?.keyField ?? detail?.keyField ?? rowActions?.keyField

    if (component.rowsFrom && !parent) {
        return (
            <section aria-label={component.title} className="min-w-0 rounded-lg border bg-card">
                <div className="border-b p-4 max-[880px]:px-3 max-[880px]:py-2">
                    <WorkspaceComponentTitle title={component.title} source={source} query={query} />
                </div>
                <p role="status" className="p-5 text-sm text-muted-foreground wrap-anywhere">
                    请先在「{parentTitle}」中选择一行，点击「查看关联」。
                </p>
            </section>
        )
    }

    function renderRows(button?: RowButton) {
        return (
            <WorkspaceQueryContent result={result} hideWhileRefreshing={Boolean(relatedRows || parent || rowActions)}>
                {() => (
                    <WorkspaceTable
                        lookup={query.lookup}
                        fields={query.fields}
                        columns={component.columns}
                        layout={layout}
                        leadingHeader={selection.header}
                        leadingCell={selection.cell}
                        rows={displayedRows}
                        copyReady={result.status === "ready" && !result.pending}
                        orderBy={orderBy ?? query.orderBy}
                        sortOrders={state.options?.sorts}
                        onSort={state.onSort}
                        rowKeyField={keyField}
                        selectedKey={relatedRows?.selected}
                        rowAction={keyField ? (row) => (
                            <RowActions
                                row={row}
                                relatedRows={relatedRows}
                                controls={controls}
                                detailField={detail?.keyField}
                                onDetail={(key, trigger) => {
                                    detailTrigger.current = trigger
                                    setRowKey(key)
                                }}
                            >
                                {button?.(row)}
                            </RowActions>
                        ) : undefined}
                    />
                )}
            </WorkspaceQueryContent>
        )
    }

    return (
        <TableViewport title={component.title}>
            {(fullscreen) => <>
                <TableHeaderTools {...props} layout={layout} selection={selection} fullscreen={fullscreen} />
                {state.localControls.length > 0 && (
                    <WorkspaceFilterControls controls={state.localControls} applied={state.local} onApply={state.onApply} />
                )}
                {selection.bar}
                {rowActions ? rowActions.render(renderRows) : renderRows()}
                {result.status === "ready" && (
                    <TableSummaryBar fields={query.fields} columns={layout.columns} rows={result.rows} selected={selection.selected}
                        summary={summary} onSummary={onSummary} result={totals} onDrill={state.onDrill} />
                )}
                {(!parent || (result.status === "ready" && !result.refreshing)) && (
                    <WorkspacePagination
                        offset={offset}
                        limit={state.options?.pageSize ?? query.limit}
                        defaultLimit={query.limit}
                        onLimit={(size) => state.apply({ ...state.options, pageSize: size === query.limit ? undefined : size })}
                        count={result.rows.length}
                        hasMore={result.hasMore}
                        pending={result.pending}
                        onPage={state.onPage}
                    />
                )}
                {detail && (
                    <Sheet open={rowKey !== null} onOpenChange={(open) => { if (!open) setRowKey(null) }}>
                        <SheetContent showCloseButton={false} finalFocus={detailTrigger} className="w-full gap-0 overflow-y-auto sm:max-w-md">
                            <SheetHeader className="flex-row items-center justify-between gap-2 border-b">
                                <SheetTitle className="min-w-0 wrap-break-word">{detail.title}</SheetTitle>
                                <SheetClose render={<Button type="button" variant="ghost" size="sm" />}>关闭详情</SheetClose>
                            </SheetHeader>
                            {index >= 0 && detailKeys.length > 1 && (
                                <div className="flex items-center justify-between border-b px-4 py-2">
                                    <Button variant="outline" size="sm" disabled={!index || result.pending}
                                        onClick={() => setRowKey(detailKeys[index - 1]!)}>上一条</Button>
                                    <span aria-live="polite" className="text-xs text-muted-foreground">本页 {index + 1} / {detailKeys.length}</span>
                                    <Button variant="outline" size="sm" disabled={index + 1 >= detailKeys.length || result.pending}
                                        onClick={() => setRowKey(detailKeys[index + 1]!)}>下一条</Button>
                                </div>
                            )}
                            {rowKey !== null && detail.render(rowKey)}
                        </SheetContent>
                    </Sheet>
                )}
            </>}
        </TableViewport>
    )
}
