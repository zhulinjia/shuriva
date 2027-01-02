import { memo, useMemo, useRef, type CSSProperties, type ReactNode } from "react"
import { ArrowDown, ArrowUp, Braces, Maximize2 } from "lucide-react"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useEventCallback } from "@/components/ui/use-event-callback"
import type { WorkspaceQuery, WorkspaceTableColumn as Column } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import type { BlockConfig, BlockResult } from "../shared/types"
import { useTableViewport } from "./use-table-viewport"
import { largePageCells, useInitialRows } from "./use-initial-rows"
import { recordKey } from "./record-key"
import { renderTableValue } from "./cells/table-value"
import { CellActions } from "./cells/cell-actions"
import { autoFoldAt } from "./cells/text-preview"
import { ColumnMenu } from "./columns/column-menu"
import type { SearchProps } from "./filters/rules"
import { cellContent, decisionAt, type DisplayPage } from "./cells/display-page"
import { groupHeaders, selectionWidth, tableGeometry, type ColumnPosition } from "./columns/geometry"
import { cellStyles, position } from "./columns/cell-styles"
import { ResizeHandle } from "./columns/resize-handle"
import type { TableLayout } from "./columns"
import { handleCellKey, useClipboard } from "./selection/clipboard"

type Sort = NonNullable<WorkspaceQuery["orderBy"]>
type TableProps = {
    scripts?: BlockResult["columnScripts"]
    search: SearchProps
    fields: readonly string[]
    disabledSorts?: readonly string[]
    columns?: readonly Column[]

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
    pageKey?: string
    busy?: boolean
    retained?: boolean
}

function ColumnHeaders({ slots, layout, onSort, orders, sortable, rowLayout, scripts, search }: Pick<TableProps, "scripts" | "search"> & {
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
                className="group/header relative h-9 bg-muted pr-8 pl-3 max-[880px]:pl-2"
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
                {layout && <ColumnMenu column={column} layout={layout} scripts={scripts} search={search}
                    onSort={sortable.includes(field) ? onSort : undefined} />}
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

type RowOptions = Pick<TableProps, "rows" | "rowKeyField" | "selectedKey" | "rowAction" |
    "leadingCell" | "checked" | "decisions" | "history" | "retained" | "transforms">


// The selection and action controls update independently of the data cells.
const RowCells = memo(function RowCells({ row, transforms, index, visible, decisions, history, styles, copy }: {
    row: WorkspaceQueryRow
    transforms: TableProps["transforms"]
    index: number
    visible: readonly Column[]
    decisions?: DisplayPage
    history?: boolean
    styles: ReturnType<typeof cellStyles>
    copy: boolean
}) {
    const values = useMemo(() => visible.map(column => {
        const { field } = column
        const decision = decisionAt(decisions, field, index)
        const content = !decision && transforms?.some(item => item.target === field)
            ? { kind: "error" as const, message: undefined } : cellContent(row, column, decision)
        const value = content.kind === "error" ? (
            <span className="text-muted-foreground">{content.message ?? (history ? "不可预览" : "处理失败")}</span>
        ) : renderTableValue(content.value, content.appearance)
        const json = !decision && row[field] !== null && typeof row[field] === "object"
        return { kind: content.kind, value, json, title: content.kind === "text" ? content.value : undefined }
    }), [row, transforms, index, visible, decisions, history])

    return visible.map(({ field }, colIndex) => {
        const { kind, value, title, json } = values[colIndex]!
        const copyable = copy && kind !== "error"
        return (
            <td
                key={field}
                data-copy-column={copyable ? colIndex : undefined}
                tabIndex={copy ? (index === 0 && colIndex === 0 ? 0 : -1) : undefined}
                aria-keyshortcuts={copyable ? "Control+C Meta+C" : undefined}
                title={title}
                className={styles[colIndex]!.className}
                style={styles[colIndex]!.style}
            >
                {copyable && title && (json || title.length > autoFoldAt) && (
                    <button type="button" data-view-content aria-label={json ? "查看 JSON" : "查看完整内容"}
                        title={json ? "查看 JSON" : "查看完整内容"}
                        className="float-right ml-1 inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2">
                        {json ? <Braces className="size-4" /> : <Maximize2 className="size-3.5" />}
                    </button>
                )}
                {value}
            </td>
        )
    })
})

const selectionColumn = { width: selectionWidth }

const WorkspaceRow = memo(function WorkspaceRow({
    row, index, checked, highlighted, leadingCell, rowAction, actions, transforms,
    visible, cells, decisions, history, copy,
}: Pick<RowOptions, "leadingCell" | "rowAction" | "transforms" | "decisions" | "history"> & {
    row: WorkspaceQueryRow
    index: number
    checked: boolean
    highlighted: boolean
    visible: readonly Column[]
    cells: ReturnType<typeof cellStyles>
    actions?: CSSProperties
    copy: boolean
}) {
    return (
        <TableRow
            className="bg-card hover:bg-muted"
            data-state={highlighted ? "selected" : undefined}
        >
            {leadingCell && <TableCell style={selectionColumn} className="sticky left-0 z-1 bg-inherit p-0 text-center">{leadingCell(index, checked)}</TableCell>}
            <RowCells row={row} transforms={transforms} index={index} visible={visible} styles={cells}
                decisions={decisions} history={history} copy={copy} />
            {rowAction && (
                <TableCell style={actions} className="border-l bg-inherit px-2 py-1.5 whitespace-normal wrap-anywhere [&>div]:flex-wrap">
                    {rowAction(row)}
                </TableCell>
            )}
        </TableRow>
    )
})

const WorkspaceRows = memo(function WorkspaceRows({
    rows, rowKeyField, selectedKey, rowAction, leadingCell, checked, decisions, history, retained, transforms,
    visible, slots, rowLayout, actions, density, copyColumns, write, scripts, search, feedback, fields,
}: RowOptions & Pick<TableProps, "scripts" | "search" | "fields"> & {
    feedback: ReactNode
    density: TableLayout["density"]
    visible: readonly Column[]
    slots?: ColumnPosition[]
    rowLayout: boolean
    actions?: CSSProperties
    copyColumns?: readonly Column[]
    write: ReturnType<typeof useClipboard>["write"]
}) {
    const { padding, placeholder } = densityClasses[density]
    const { body, mounted } = useInitialRows(rows.length, visible.length, rowLayout)
    const cells = useMemo(() => cellStyles(visible, slots, padding, rowLayout), [visible, slots, padding, rowLayout])
    return (
        <CellActions scripts={scripts} search={search} write={write} feedback={feedback}
            page={copyColumns && { rows, fields, columns: copyColumns, decisions }}>
            <TableBody ref={body} aria-busy={mounted ? true : undefined} inert={retained}
                className={rows.length ? undefined : "after:table-row after:h-(--last-body-height)"} onKeyDown={copyColumns ? (event) =>
                handleCellKey(event, rows, copyColumns, write, decisions) : undefined}>
                {rows.map((row, index) => {
                    const id = recordKey(row, rowKeyField)
                    const key = id !== undefined ? `record:${typeof id}:${id}` : `index:${index}`
                    if (mounted && !mounted.has(index)) return <tr key={key} aria-hidden data-pending-row className={placeholder} />
                    return <WorkspaceRow key={key} row={row} index={index} highlighted={selectedKey !== undefined && id === selectedKey}
                        checked={!!checked?.has(index)} leadingCell={leadingCell} rowAction={rowAction} actions={actions}
                        transforms={transforms} visible={visible} cells={cells}
                        decisions={decisions} history={history} copy={!!copyColumns} />
                })}
            </TableBody>
        </CellActions>
    )
})

const stickyActions = position({ right: 0 })

export function WorkspaceTable(props: TableProps) {
    const { fields, columns, orderBy, sortOrders, onSort, rowAction, disabledSorts,
        leadingHeader, leadingCell, layout, history, copyReady, busy, retained, pageKey } = props
    const visible = layout?.visible ?? fields.map((field) => columns?.find((item) => item.field === field) ?? { field })
    const clipboard = useClipboard()
    const write = useEventCallback(clipboard.write)
    const canCopy = copyReady && !history && !busy && !retained && layout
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
                        <ColumnHeaders scripts={props.scripts} search={props.search} rowLayout={rowLayout}
                            sortable={fields.filter(field => !disabledSorts?.includes(field))} slots={geometry.slots}
                            layout={layout} orders={sortOrders ?? (orderBy ? [orderBy] : [])} onSort={onSort} />
                        {rowAction && <TableHead scope="col" style={actions} className="border-l bg-muted px-3">操作</TableHead>}
                    </TableRow>
                </TableHeader>
                <WorkspaceRows rows={props.rows} rowKeyField={props.rowKeyField} selectedKey={props.selectedKey}
                    fields={fields} scripts={props.scripts} search={props.search} feedback={clipboard.feedback}
                    rowAction={rowAction} leadingCell={leadingCell} checked={props.checked} decisions={props.decisions}
                    history={history} retained={retained}
                    transforms={props.transforms} visible={visible} slots={slots} rowLayout={rowLayout} actions={actions}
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
