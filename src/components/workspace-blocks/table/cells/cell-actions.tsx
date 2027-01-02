import { useEffect, useState, type ReactElement, type ReactNode } from "react"
import { Copy, FileText, ListFilter, PanelRight, ListFilterPlus } from "lucide-react"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu"
import { ContentViewer } from "../../shared/content-viewer"
import type { BlockResult } from "../../shared/types"
import { FormatColumnItem } from "../columns/column-menu"
import { appendRule, cellRules, queryError, updateQuery, type SearchProps } from "../filters/rules"
import { copyCellText, type CopyOptions } from "../selection/copy-text"
import type { useClipboard } from "../selection/clipboard"
import { SelectedRow } from "../selection/selected-row"
import { cellContent, decisionAt } from "./display-page"

type ActiveCell = {
    index: number
    row: CopyOptions["rows"][number]
    field: string
    mode: "menu" | "viewer" | "row"
}

// One menu for the entire body, including wide, progressively mounted tables.
export function CellActions({ children, scripts, page, search, write, feedback }: {
    children: ReactElement
    scripts?: BlockResult["columnScripts"]
    page?: CopyOptions
    search: SearchProps
    write: ReturnType<typeof useClipboard>["write"]
    feedback: ReactNode
}) {
    const [active, setActive] = useState<ActiveCell>()
    function open(target: EventTarget | null, mode: ActiveCell["mode"]) {
        const cell = target instanceof Element && target.closest<HTMLTableCellElement>("td[data-copy-column]")
        if (!cell || !page || !(cell.parentElement instanceof HTMLTableRowElement)) return false
        const index = cell.parentElement.sectionRowIndex
        const row = page.rows[index]
        const column = page.columns[Number(cell.dataset.copyColumn)]
        if (!row || !column) return false
        setActive({ index, row, field: column.field, mode })
        return true
    }
    const column = active && page?.columns.find(c => c.field === active.field && !c.hidden)
    const decision = active && decisionAt(page?.decisions, active.field, active.index)
    const content = active && column && page?.rows[active.index] === active.row && cellContent(active.row, column, decision)
    const ready = content && content.kind === "text" ? content : undefined
    if (active && !ready) setActive(undefined)
    const deadline = ready?.deadline
    useEffect(() => {
        if (deadline === undefined) return
        const timer = window.setTimeout(() => setActive(undefined), Math.max(0, deadline - performance.now()))
        return () => window.clearTimeout(timer)
    }, [deadline])
    const close = () => setActive(undefined)
    const copy = () => {
        if (active && column) void write(copyCellText(active.row, column, decision), "已复制单元格")
    }
    const original = active && !decision ? active.row[active.field] : undefined
    const rules = active && original !== undefined && search.fields.includes(active.field)
        ? cellRules(active.field, original, search.columns?.find(c => c.field === active.field)?.filter) : []
    return <>
        <ContextMenu disabled={!page} open={active?.mode === "menu" && !!ready} onOpenChange={(next, details) => {
            if (next) {
                if (!open(details.event.target, "menu")) details.cancel()
            } else setActive(current => current?.mode === "menu" ? undefined : current)
        }}>
            <ContextMenuTrigger render={children} className="select-auto" onClick={event => {
                if (event.target instanceof Element && event.target.closest("[data-view-content]")) open(event.target, "viewer")
            }} onKeyDown={event => {
                if (event.key === "Enter" && event.target instanceof HTMLTableCellElement) open(event.target, "viewer")
            }} />
            {active && ready && <ContextMenuContent className="min-w-40">
                <ContextMenuItem onClick={copy}><Copy />复制</ContextMenuItem>
                <ContextMenuItem onClick={() => setActive({ ...active, mode: "viewer" })}><FileText />查看完整内容</ContextMenuItem>
                <ContextMenuItem onClick={() => setActive({ ...active, mode: "row" })}><PanelRight />查看本行详情</ContextMenuItem>
                <ContextMenuSeparator className="last:hidden" />
                {rules.map((rule, index) => {
                    const where = appendRule(search.value?.where, rule)
                    if (!where || queryError({ ...search.value, where }, search.fixedCount ?? 0)) return null
                    return <ContextMenuItem key={rule.operator} onClick={() => updateQuery(search, { where })}>
                        {index ? <><ListFilter />排除此值</> : <><ListFilterPlus />仅显示此值</>}
                    </ContextMenuItem>
                })}
                <FormatColumnItem scripts={scripts} field={active.field} />
            </ContextMenuContent>}
        </ContextMenu>
        {active?.mode === "viewer" && ready && column && <ContentViewer title={column.label ?? column.field}
            text={ready.value} autoJson={typeof original !== "number" && typeof original !== "boolean"}
            onCopy={copy} onClose={close} feedback={feedback} />}
        {active?.mode === "row" && ready && page && <SelectedRow page={page} initial={active.index} linear onClose={close} />}
    </>
}
