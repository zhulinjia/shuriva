import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { ArrowDown, ArrowUp } from "lucide-react"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import type { WorkspaceQuery, WorkspaceTableColumn as Column } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { indexLookupFields, isUnmatched } from "../shared/lookup-fields"
import { recordKey } from "./record-key"
import { WorkspaceTableValue } from "./cells/table-value"
import { rowHighlightClass } from "./cells/format-value"
import { groupHeaders, tableGeometry, type ColumnPosition } from "./columns/geometry"
import { ResizeHandle } from "./columns/resize-handle"
import type { TableLayout } from "./columns"
import { handleCellKey, useClipboard } from "./selection/clipboard"

type Sort = NonNullable<WorkspaceQuery["orderBy"]>
type TableProps = {
    fields: readonly string[]
    columns?: readonly Column[]
    lookup?: WorkspaceQuery["lookup"]
    rows: readonly WorkspaceQueryRow[]
    orderBy: WorkspaceQuery["orderBy"]
    onSort?: (order: Sort, additive?: boolean) => void
    sortOrders?: readonly Sort[]
    rowKeyField?: string
    selectedKey?: string | number
    rowAction?: (row: WorkspaceQueryRow) => ReactNode
    leadingHeader?: ReactNode
    leadingCell?: (row: WorkspaceQueryRow, index: number) => ReactNode
    layout?: TableLayout
    copyReady?: boolean
}

function position({ left, right }: { left?: number; right?: number }): CSSProperties {
    return left !== undefined || right !== undefined ? { position: "sticky", zIndex: 1, left, right } : {}
}

function ColumnHeaders({ slots, layout, onSort, orders, sortable }: {
    sortable: readonly string[]
    slots: ColumnPosition[]
    layout?: TableLayout
    onSort?: TableProps["onSort"]
    orders: readonly Sort[]
}) {
    const dragging = useRef<string | undefined>(undefined)
    return slots.map(({ column, width, ...offsets }) => {
        const { field, label = field, hint } = column
        const title = [hint, label === field ? undefined : field].filter(Boolean).join(" · ") || label
        const priority = orders.findIndex((order) => order.field === field)
        const direction = orders[priority]?.direction
        const DirectionIcon = direction === "asc" ? ArrowUp : ArrowDown
        const ariaSort = direction === "asc" ? "ascending" : direction === "desc" ? "descending" : undefined
        return (
            <TableHead
                key={field}
                scope="col"
                title={title}
                className="relative h-9 bg-muted pr-3 pl-3 max-[880px]:pl-2"
                style={{ textAlign: column.align, ...position(offsets) }}
                aria-label={label}
                aria-sort={ariaSort}
                onDragOver={(event) => {
                    if (!dragging.current) return
                    event.preventDefault()
                    event.dataTransfer.dropEffect = "move"
                }}
                onDrop={(event) => {
                    if (!dragging.current) return
                    event.preventDefault()
                    layout?.move(dragging.current, field)
                    dragging.current = undefined
                }}
            >
                {onSort && sortable.includes(field) ? (
                    <button
                        type="button"
                        draggable={Boolean(layout)}
                        title={title}
                        aria-label={label}
                        onDragStart={(event) => {
                            dragging.current = field
                            event.dataTransfer.effectAllowed = "move"
                            event.dataTransfer.setData("application/x-table-column", "move")
                        }}
                        onDragEnd={() => { dragging.current = undefined }}
                        className="inline-flex min-h-8 max-w-full items-center gap-1 rounded-sm align-middle hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={(event) => onSort({ field, direction: direction === "asc" ? "desc" : "asc" }, event.shiftKey)}
                    >
                        <span className="truncate">{label}</span>
                        {direction && <DirectionIcon aria-hidden className="size-3.5 shrink-0" />}
                        {priority >= 0 && orders.length > 1 && <span aria-hidden className="text-xs">{priority + 1}</span>}
                    </button>
                ) : <span className="block truncate">{label}</span>}
                {layout && <ResizeHandle label={label} width={width} change={(value) => layout.change(field, { width: value })} />}
            </TableHead>
        )
    })
}

function GroupRow({ slots, leading, actions }: { slots: ColumnPosition[]; leading: boolean; actions: boolean }) {
    const groups = groupHeaders(slots)
    if (!groups.length) return null
    return (
        <TableRow>
            {leading && <TableHead className="h-7" />}
            {groups.map(({ field, title, count, ...offsets }) => (
                <TableHead
                    key={field}
                    scope="colgroup"
                    colSpan={count}
                    className="h-7 truncate border-r bg-muted text-center text-xs text-muted-foreground"
                    title={title}
                    style={position(offsets)}
                >{title}</TableHead>
            ))}
            {actions && <TableHead className="h-7" />}
        </TableRow>
    )
}

function useTableWidth() {
    const container = useRef<HTMLDivElement>(null)
    const [width, setWidth] = useState(0)
    useEffect(() => {
        const element = container.current
        if (!element) return
        const observer = new ResizeObserver(() => setWidth(element.clientWidth))
        observer.observe(element)
        return () => observer.disconnect()
    }, [])
    return { container, width }
}

const densityClasses = {
    compact: "py-1",
    normal: "py-1.5",
    relaxed: "py-3",
}

export function WorkspaceTable({
    fields, columns, rows, orderBy, sortOrders, onSort, rowKeyField, selectedKey, rowAction, lookup,
    leadingHeader, leadingCell, layout, copyReady,
}: TableProps) {
    const { container, width } = useTableWidth()
    const clipboard = useClipboard()
    const canCopy = copyReady && layout
    const lookupFields = indexLookupFields(fields, lookup)
    const visible = layout?.visible ?? fields.map((field) => columns?.find((item) => item.field === field) ?? { field })
    const geometry = tableGeometry(visible, width, Boolean(leadingCell), Boolean(rowAction))
    const actions = geometry.stickyActions ? position({ right: 0 }) : undefined
    const padding = densityClasses[layout?.density ?? "normal"]
    return (
        <div ref={container} className="relative isolate w-full min-w-0 [&>[data-slot=table-container]]:max-h-[65dvh]">
            <Table className="table-fixed text-left" style={{ width: geometry.width }}>
                <colgroup>
                    {leadingCell && <col style={{ width: geometry.leadingWidth }} />}
                    {geometry.slots.map(({ column, width }) => <col key={column.field} style={{ width }} />)}
                    {rowAction && <col style={{ width: geometry.actionsWidth }} />}
                </colgroup>
                <TableHeader className="sticky top-0 z-10 bg-muted">
                    <GroupRow slots={geometry.slots} leading={Boolean(leadingCell)} actions={Boolean(rowAction)} />
                    <TableRow>
                        {leadingCell && <TableHead scope="col" className="sticky left-0 z-1 bg-muted text-center">{leadingHeader}</TableHead>}
                        <ColumnHeaders sortable={fields} slots={geometry.slots} layout={layout} orders={sortOrders ?? (orderBy ? [orderBy] : [])} onSort={onSort} />
                        {rowAction && <TableHead scope="col" style={actions} className="border-l bg-muted px-3">操作</TableHead>}
                    </TableRow>
                </TableHeader>
                <TableBody onKeyDown={canCopy ? (event) => handleCellKey(event, rows, visible, lookupFields, clipboard.write) : undefined}>
                    {rows.map((row, index) => {
                        const id = recordKey(row, rowKeyField)
                        const key = id !== undefined ? `record:${typeof id}:${id}` : `index:${index}`
                        return (
                            <TableRow
                                key={key}
                                className={`bg-card hover:bg-muted ${rowHighlightClass(row, columns)}`}
                                data-state={selectedKey !== undefined && id === selectedKey ? "selected" : undefined}
                            >
                                {leadingCell && <TableCell className="sticky left-0 z-1 bg-inherit text-center">{leadingCell(row, index)}</TableCell>}
                                {geometry.slots.map(({ column, ...offsets }, colIndex) => {
                                    const { field, format, align, wrap } = column
                                    return (
                                        <TableCell
                                            key={field}
                                            data-copy-column={canCopy ? colIndex : undefined}
                                            tabIndex={canCopy ? (index === 0 && colIndex === 0 ? 0 : -1) : undefined}
                                            aria-keyshortcuts={canCopy ? "Control+C Meta+C" : undefined}
                                            title={canCopy ? "方向键移动，Ctrl / ⌘ + C 复制单元格" : undefined}
                                            style={{ textAlign: align, ...position(offsets) }}
                                            className={`overflow-hidden bg-inherit px-3 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-[880px]:px-2 ${padding} ${wrap === false
                                                ? "truncate [&>*]:whitespace-nowrap" : "whitespace-normal wrap-anywhere"}`}
                                        >
                                            {isUnmatched(row, field, lookupFields) ? "未匹配" : (
                                                <WorkspaceTableValue value={row[field]} format={format} column={column} row={row} />
                                            )}
                                        </TableCell>
                                    )
                                })}
                                {rowAction && (
                                    <TableCell style={actions} className="border-l bg-inherit px-2 py-1.5 whitespace-normal wrap-anywhere [&>div]:flex-wrap">
                                        {rowAction(row)}
                                    </TableCell>
                                )}
                            </TableRow>
                        )
                    })}
                </TableBody>
            </Table>
            {canCopy && clipboard.feedback && (
                <div className="pointer-events-none absolute right-2 bottom-2 z-20 max-w-[95%] rounded-md border bg-popover px-3 py-1 shadow-sm">
                    {clipboard.feedback}
                </div>
            )}
        </div>
    )
}
