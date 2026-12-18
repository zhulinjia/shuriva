import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { ArrowDown, ArrowUp } from "lucide-react"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import type { WorkspaceQuery, WorkspaceTableColumn as Column } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { indexLookupFields } from "../shared/lookup-fields"
import type { BlockConfig } from "../shared/types"
import { recordKey } from "./record-key"
import { WorkspaceTableValue } from "./cells/table-value"
import { cellContent, type DisplayPage } from "./cells/display-page"
import { rowHighlightClass } from "./cells/format-value"
import { groupHeaders, tableGeometry, type ColumnPosition } from "./columns/geometry"
import { ResizeHandle } from "./columns/resize-handle"
import type { TableLayout } from "./columns"
import { handleCellKey, useClipboard } from "./selection/clipboard"

type Sort = NonNullable<WorkspaceQuery["orderBy"]>
type TableProps = {
    fields: readonly string[]
    disabledSorts?: readonly string[]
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
    decisions?: DisplayPage
    transforms?: BlockConfig<"table">["transforms"]
    history?: boolean
    copyReady?: boolean
    pageKey?: string
    busy?: boolean
    retained?: boolean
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

function useTableWidth(visible: readonly Column[], leading: boolean, actions: boolean) {
    const container = useRef<HTMLDivElement>(null)
    const [width, setWidth] = useState(0)
    useEffect(() => {
        const element = container.current
        if (!element) return
        const observer = new ResizeObserver(() => {
            const next = element.clientWidth
            // A wide table often keeps the same column sizes and pinned offsets as its viewport changes.
            setWidth((current) => {
                if (next === current) return current
                const before = tableGeometry(visible, current, leading, actions)
                const after = tableGeometry(visible, next, leading, actions)
                if (before.width !== after.width || (actions && before.stickyActions !== after.stickyActions)) return next
                const moved = before.slots.some(({ left, right }, i) =>
                    left !== after.slots[i]?.left || right !== after.slots[i]?.right)
                return moved ? next : current
            })
        })
        observer.observe(element)
        return () => observer.disconnect()
    }, [visible, leading, actions])
    return { container, width }
}

const densityClasses = {
    compact: "py-1",
    normal: "py-1.5",
    relaxed: "py-3",
}

type RowOptions = Pick<TableProps, "columns" | "rows" | "rowKeyField" | "selectedKey" | "rowAction" |
    "leadingCell" | "decisions" | "history" | "retained" | "transforms" | "layout">

function WorkspaceRows({ options, geometry, lookupFields, actions, copyColumns, clipboard }: {
    options: RowOptions
    geometry: ReturnType<typeof tableGeometry>
    lookupFields: ReturnType<typeof indexLookupFields>
    actions?: CSSProperties
    copyColumns?: readonly Column[]
    clipboard: ReturnType<typeof useClipboard>
}) {
    const { columns, rows, rowKeyField, selectedKey, rowAction, leadingCell, decisions, history, retained, transforms, layout } = options
    const styles = transforms ? columns?.filter((column) => !transforms.some(({ target }) => column.field === target)) : columns
    const padding = densityClasses[layout?.density ?? "normal"]
    return (
        <TableBody inert={retained} onKeyDown={copyColumns ? (event) =>
            handleCellKey(event, rows, copyColumns, lookupFields, clipboard.write, decisions) : undefined}>
            {rows.map((row, index) => {
                const id = recordKey(row, rowKeyField)
                const key = id !== undefined ? `record:${typeof id}:${id}` : `index:${index}`
                // Keep the original record for navigation and actions only. Conditions on
                // other columns must see neither scripted text nor its original input.
                const styleRow = transforms ? { ...row } : row
                if (transforms) for (const { target } of transforms) delete styleRow[target]
                return (
                    <TableRow
                        key={key}
                        className={`bg-card hover:bg-muted ${rowHighlightClass(styleRow, styles)}`}
                        data-state={selectedKey !== undefined && id === selectedKey ? "selected" : undefined}
                    >
                        {leadingCell && <TableCell className="sticky left-0 z-1 bg-inherit p-0 text-center">{leadingCell(row, index)}</TableCell>}
                        {geometry.slots.map(({ column, ...offsets }, colIndex) => {
                            const { field, format, align, wrap } = column
                            const content = cellContent(row, column, lookupFields, decisions?.get(field)?.[index])
                            const copyable = copyColumns && content.kind !== "error"
                            return (
                                <TableCell
                                    key={field}
                                    data-copy-column={copyable ? colIndex : undefined}
                                    tabIndex={copyColumns ? (index === 0 && colIndex === 0 ? 0 : -1) : undefined}
                                    aria-keyshortcuts={copyable ? "Control+C Meta+C" : undefined}
                                    title={copyable && content.kind === "inherit" ? "方向键移动，Ctrl / ⌘ + C 复制单元格" : undefined}
                                    style={{ textAlign: align, ...position(offsets) }}
                                    className={`overflow-hidden bg-inherit px-3 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-[880px]:px-2 ${padding} ${wrap === false
                                        ? "truncate [&>*]:whitespace-nowrap" : "whitespace-normal wrap-anywhere"}`}
                                >
                                    {content.kind === "error" ? (
                                        <span className="text-muted-foreground">{content.message ?? (history ? "不可预览" : "处理失败")}</span>
                                    ) : content.kind === "text" ? content.value : (
                                        <WorkspaceTableValue value={styleRow[field]} format={format} column={column} row={styleRow} />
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
    )
}

export function WorkspaceTable(props: TableProps) {
    const { fields, columns, orderBy, sortOrders, onSort, rowAction, lookup, disabledSorts,
        leadingHeader, leadingCell, layout, history, copyReady, busy, retained, pageKey } = props
    const visible = layout?.visible ?? fields.map((field) => columns?.find((item) => item.field === field) ?? { field })
    const { container, width } = useTableWidth(visible, Boolean(leadingCell), Boolean(rowAction))
    // Keep horizontal position, and only return to the top when the replacement page is visible.
    useLayoutEffect(() => {
        const viewport = container.current?.querySelector('[data-slot="table-container"]')
        if (viewport) viewport.scrollTop = 0
    }, [container, pageKey])
    const clipboard = useClipboard()
    const canCopy = copyReady && !history && !busy && !retained && layout
    const lookupFields = indexLookupFields(fields, lookup)
    const geometry = tableGeometry(visible, width, Boolean(leadingCell), Boolean(rowAction))
    const actions = geometry.stickyActions ? position({ right: 0 }) : undefined
    return (
        <div ref={container} className="relative isolate w-full min-w-0 [&>[data-slot=table-container]]:max-h-[65dvh]">
            <Table aria-busy={busy} className="table-fixed text-left" style={{ width: geometry.width }}>
                <colgroup>
                    {leadingCell && <col style={{ width: geometry.leadingWidth }} />}
                    {geometry.slots.map(({ column, width }) => <col key={column.field} style={{ width }} />)}
                    {rowAction && <col style={{ width: geometry.actionsWidth }} />}
                </colgroup>
                <TableHeader inert={busy} className="sticky top-0 z-10 bg-muted">
                    <GroupRow slots={geometry.slots} leading={Boolean(leadingCell)} actions={Boolean(rowAction)} />
                    <TableRow>
                        {leadingCell && <TableHead scope="col" className="sticky left-0 z-1 bg-muted px-0 text-center">{leadingHeader}</TableHead>}
                        <ColumnHeaders sortable={fields.filter(field => !disabledSorts?.includes(field))} slots={geometry.slots} layout={layout} orders={sortOrders ?? (orderBy ? [orderBy] : [])} onSort={onSort} />
                        {rowAction && <TableHead scope="col" style={actions} className="border-l bg-muted px-3">操作</TableHead>}
                    </TableRow>
                </TableHeader>
                <WorkspaceRows options={props} geometry={geometry} lookupFields={lookupFields} actions={actions}
                    copyColumns={canCopy ? visible : undefined} clipboard={clipboard} />
            </Table>
            {canCopy && clipboard.feedback && (
                <div className="pointer-events-none absolute right-2 bottom-2 z-20 max-w-[95%] rounded-md border bg-popover px-3 py-1 shadow-sm">
                    {clipboard.feedback}
                </div>
            )}
        </div>
    )
}
