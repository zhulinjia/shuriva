import { memo, useMemo, useRef, type CSSProperties, type ReactNode } from "react"
import { ArrowDown, ArrowUp } from "lucide-react"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useEventCallback } from "@/components/ui/use-event-callback"
import type { WorkspaceQuery, WorkspaceTableColumn as Column } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { indexLookupFields } from "../shared/lookup-fields"
import type { BlockConfig } from "../shared/types"
import { useTableViewport } from "./use-table-viewport"
import { largePageCells, useInitialRows } from "./use-initial-rows"
import { recordKey } from "./record-key"
import { renderTableValue } from "./cells/table-value"
import { cellContent, type DisplayPage } from "./cells/display-page"
import { rowHighlightClass } from "./cells/format-value"
import { groupHeaders, selectionWidth, tableGeometry, type ColumnPosition } from "./columns/geometry"
import { cellStyles, position } from "./columns/cell-styles"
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
    leadingCell?: (index: number, checked: boolean) => ReactNode
    checked?: ReadonlySet<number>
    layout?: TableLayout
    decisions?: DisplayPage
    transforms?: BlockConfig<"table">["transforms"]
    history?: boolean
    copyReady?: boolean
    snapshotAt?: number
    pageKey?: string
    busy?: boolean
    retained?: boolean
}

function ColumnHeaders({ slots, layout, onSort, orders, sortable, rowLayout }: {
    rowLayout: boolean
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
                style={{ textAlign: column.align, width: rowLayout ? width : undefined, ...position(offsets) }}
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

function GroupRow({ slots, leading, actions, rowLayout }: {
    slots: ColumnPosition[]; leading: boolean; actions: boolean; rowLayout: boolean
}) {
    const groups = groupHeaders(slots)
    if (!groups.length) return null
    return (
        <TableRow>
            {leading && <TableHead className="h-7" />}
            {groups.map(({ field, title, count, width, ...offsets }) => (
                <TableHead
                    key={field}
                    scope="colgroup"
                    colSpan={count}
                    className="h-7 truncate border-r bg-muted text-center text-xs text-muted-foreground"
                    title={title}
                    style={{ ...position(offsets), width: rowLayout ? width : undefined }}
                >{title}</TableHead>
            ))}
            {actions && <TableHead className="h-7" />}
        </TableRow>
    )
}

const densityClasses = {
    compact: { padding: "py-1", placeholder: "h-[29px]" },
    normal: { padding: "py-1.5", placeholder: "h-[33px]" },
    relaxed: { padding: "py-3", placeholder: "h-[45px]" },
}

type RowOptions = Pick<TableProps, "columns" | "rows" | "rowKeyField" | "selectedKey" | "rowAction" |
    "leadingCell" | "checked" | "snapshotAt" | "decisions" | "history" | "retained" | "transforms">

type LookupFields = ReturnType<typeof indexLookupFields>

// The selection and action controls update independently of the data cells.
const RowCells = memo(function RowCells({ row, styleRow, index, visible, lookupFields, decisions, history, styles, copy, snapshotAt }: {
    row: WorkspaceQueryRow
    styleRow: WorkspaceQueryRow
    index: number
    visible: readonly Column[]
    lookupFields: LookupFields
    decisions?: DisplayPage
    history?: boolean
    snapshotAt?: number
    styles: ReturnType<typeof cellStyles>
    copy: boolean
}) {
    const values = useMemo(() => visible.map(column => {
        const { field } = column
        const content = cellContent(row, column, lookupFields, decisions?.get(field)?.[index])
        const value = content.kind === "error" ? (
            <span className="text-muted-foreground">{content.message ?? (history ? "不可预览" : "处理失败")}</span>
        ) : content.kind === "text" ? content.value : renderTableValue(styleRow[field], column, styleRow, snapshotAt)
        return { kind: content.kind, value }
    }), [row, styleRow, index, visible, lookupFields, decisions, history, snapshotAt])

    return visible.map(({ field }, colIndex) => {
        const { kind, value } = values[colIndex]!
        const copyable = copy && kind !== "error"
        return (
            <td
                key={field}
                data-copy-column={copyable ? colIndex : undefined}
                tabIndex={copy ? (index === 0 && colIndex === 0 ? 0 : -1) : undefined}
                aria-keyshortcuts={copyable ? "Control+C Meta+C" : undefined}
                title={copyable && kind === "inherit" ? "方向键移动，Ctrl / ⌘ + C 复制单元格" : undefined}
                className={styles[colIndex]!.className}
                style={styles[colIndex]!.style}
            >
                {value}
            </td>
        )
    })
})

function styleRecord(row: WorkspaceQueryRow, transforms: TableProps["transforms"]) {
    if (!transforms?.length) return row
    const record = { ...row }
    for (const { target } of transforms) delete record[target]
    return record
}

const selectionColumn = { width: selectionWidth }

const WorkspaceRow = memo(function WorkspaceRow({
    row, index, checked, highlighted, leadingCell, rowAction, actions, transforms, styles,
    visible, cells, lookupFields, decisions, history, copy, snapshotAt,
}: Pick<RowOptions, "snapshotAt" | "leadingCell" | "rowAction" | "transforms" | "decisions" | "history"> & {
    row: WorkspaceQueryRow
    index: number
    checked: boolean
    highlighted: boolean
    styles?: readonly Column[]
    visible: readonly Column[]
    cells: ReturnType<typeof cellStyles>
    lookupFields: LookupFields
    actions?: CSSProperties
    copy: boolean
}) {
    // Keep the original record for navigation and actions only. Conditions on
    // other columns must see neither scripted text nor its original input.
    const styleRow = styleRecord(row, transforms)
    return (
        <TableRow
            className={`bg-card hover:bg-muted ${rowHighlightClass(styleRow, styles, snapshotAt)}`}
            data-state={highlighted ? "selected" : undefined}
        >
            {leadingCell && <TableCell style={selectionColumn} className="sticky left-0 z-1 bg-inherit p-0 text-center">{leadingCell(index, checked)}</TableCell>}
            <RowCells row={row} styleRow={styleRow} index={index} visible={visible} styles={cells}
                lookupFields={lookupFields} decisions={decisions} history={history} copy={copy} snapshotAt={snapshotAt} />
            {rowAction && (
                <TableCell style={actions} className="border-l bg-inherit px-2 py-1.5 whitespace-normal wrap-anywhere [&>div]:flex-wrap">
                    {rowAction(row)}
                </TableCell>
            )}
        </TableRow>
    )
})

const WorkspaceRows = memo(function WorkspaceRows({
    columns, rows, rowKeyField, selectedKey, rowAction, leadingCell, checked, decisions, history, retained, transforms, snapshotAt,
    visible, slots, rowLayout, lookupFields, actions, density, copyColumns, write,
}: RowOptions & {
    density: TableLayout["density"]
    visible: readonly Column[]
    slots?: ColumnPosition[]
    rowLayout: boolean
    lookupFields: LookupFields
    actions?: CSSProperties
    copyColumns?: readonly Column[]
    write: ReturnType<typeof useClipboard>["write"]
}) {
    const { padding, placeholder } = densityClasses[density]
    const { body, mounted } = useInitialRows(rows.length, visible.length, rowLayout)
    const cells = useMemo(() => cellStyles(visible, slots, padding, rowLayout), [visible, slots, padding, rowLayout])
    const styles = transforms ? columns?.filter((column) => !transforms.some(({ target }) => column.field === target)) : columns
    return (
        <TableBody ref={body} aria-busy={mounted ? true : undefined} inert={retained}
            className={rows.length ? undefined : "after:table-row after:h-(--last-body-height)"} onKeyDown={copyColumns ? (event) =>
            handleCellKey(event, rows, copyColumns, lookupFields, write, decisions, snapshotAt) : undefined}>
            {rows.map((row, index) => {
                const id = recordKey(row, rowKeyField)
                const key = id !== undefined ? `record:${typeof id}:${id}` : `index:${index}`
                if (mounted && !mounted.has(index)) return <tr key={key} aria-hidden data-pending-row className={placeholder} />
                return <WorkspaceRow key={key} row={row} index={index} highlighted={selectedKey !== undefined && id === selectedKey}
                    checked={!!checked?.has(index)} leadingCell={leadingCell} rowAction={rowAction} actions={actions}
                    transforms={transforms} styles={styles} visible={visible} cells={cells} lookupFields={lookupFields}
                    decisions={decisions} history={history} copy={!!copyColumns} snapshotAt={snapshotAt} />
            })}
        </TableBody>
    )
})

const stickyActions = position({ right: 0 })

export function WorkspaceTable(props: TableProps) {
    const { fields, columns, orderBy, sortOrders, onSort, rowAction, lookup, disabledSorts,
        leadingHeader, leadingCell, layout, history, copyReady, busy, retained, pageKey } = props
    const visible = layout?.visible ?? fields.map((field) => columns?.find((item) => item.field === field) ?? { field })
    const clipboard = useClipboard()
    const write = useEventCallback(clipboard.write)
    const canCopy = copyReady && !history && !busy && !retained && layout
    const lookupFields = useMemo(() => indexLookupFields(fields, lookup), [fields, lookup])
    const leading = Boolean(leadingCell)
    const actionable = Boolean(rowAction)
    const { container, width } = useTableViewport(visible, leading, actionable, props.rows.length === 0, pageKey)
    const geometry = useMemo(() => tableGeometry(visible, width, leading, actionable), [visible, width, leading, actionable])
    const rowLayout = leading && !history && !actionable && !props.transforms?.length && props.rows.length * visible.length > largePageCells
    const slots = rowLayout || geometry.slots.some(slot => slot.left !== undefined || slot.right !== undefined) ? geometry.slots : undefined
    const actions = geometry.stickyActions ? stickyActions : undefined
    return (
        <div ref={container} className="relative isolate w-full min-w-0 [&>[data-slot=table-container]]:max-h-[65dvh]">
            <Table aria-busy={busy} className={rowLayout ? "table-fixed text-left workspace-wide-table" : "table-fixed text-left"} style={{ width: geometry.width }}>
                <colgroup>
                    {leadingCell && <col style={{ width: geometry.leadingWidth }} />}
                    {geometry.slots.map(({ column, width }) => <col key={column.field} style={{ width }} />)}
                    {rowAction && <col style={{ width: geometry.actionsWidth }} />}
                </colgroup>
                <TableHeader inert={busy} className="sticky top-0 z-10 bg-muted">
                    <GroupRow slots={geometry.slots} leading={leading} actions={actionable} rowLayout={rowLayout} />
                    <TableRow>
                        {leadingCell && <TableHead scope="col" className="sticky left-0 z-1 bg-muted px-0 text-center">{leadingHeader}</TableHead>}
                        <ColumnHeaders rowLayout={rowLayout} sortable={fields.filter(field => !disabledSorts?.includes(field))} slots={geometry.slots} layout={layout} orders={sortOrders ?? (orderBy ? [orderBy] : [])} onSort={onSort} />
                        {rowAction && <TableHead scope="col" style={actions} className="border-l bg-muted px-3">操作</TableHead>}
                    </TableRow>
                </TableHeader>
                <WorkspaceRows columns={columns} rows={props.rows} rowKeyField={props.rowKeyField} selectedKey={props.selectedKey}
                    rowAction={rowAction} leadingCell={leadingCell} checked={props.checked} decisions={props.decisions} snapshotAt={props.snapshotAt}
                    history={history} retained={retained}
                    transforms={props.transforms} visible={visible} slots={slots} rowLayout={rowLayout} lookupFields={lookupFields} actions={actions}
                    density={layout?.density ?? "normal"} copyColumns={canCopy ? visible : undefined} write={write} />
            </Table>
            {canCopy && clipboard.feedback && (
                <div className="pointer-events-none absolute right-2 bottom-2 z-20 max-w-[95%] rounded-md border bg-popover px-3 py-1 shadow-sm">
                    {clipboard.feedback}
                </div>
            )}
        </div>
    )
}
