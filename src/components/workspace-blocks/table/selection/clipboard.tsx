import { useEffect, useRef, useState, type KeyboardEvent } from "react"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import type { WorkspaceTableColumn } from "@shared/schemas/workspace"
import { copyCellText, type CopyResult } from "./copy-text"
import type { DisplayPage } from "../cells/display-page"

export function useClipboard() {
    const writing = useRef(false)
    const [notice, setNotice] = useState<{ message: string; failed: boolean }>()
    useEffect(() => {
        if (!notice) return
        const timer = window.setTimeout(() => setNotice(undefined), notice.failed ? 7000 : 2500)
        return () => window.clearTimeout(timer)
    }, [notice])

    async function write(result: CopyResult, message: string) {
        if (writing.current) return
        if ("error" in result) {
            setNotice({ message: result.error, failed: true })
            return
        }
        writing.current = true
        try {
            await navigator.clipboard.writeText(result.text)
            setNotice({ message, failed: false })
        } catch {
            setNotice({ message: "复制失败，请检查浏览器剪贴板权限或使用 HTTPS。", failed: true })
        } finally {
            writing.current = false
        }
    }

    const feedback = notice && (
        <span role={notice.failed ? "alert" : "status"}
            className={notice.failed ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
            {notice.message}
        </span>
    )
    return { write, feedback }
}

export function handleCellKey(
    event: KeyboardEvent<HTMLTableSectionElement>,
    rows: readonly WorkspaceQueryRow[],
    columns: readonly WorkspaceTableColumn[],
    lookup: Parameters<typeof copyCellText>[2],
    write: ReturnType<typeof useClipboard>["write"],
    decisions?: DisplayPage,
    snapshotAt?: number,
) {
    const cell = event.target
    if (!(cell instanceof HTMLTableCellElement) || !cell.hasAttribute("tabindex") || event.altKey || event.shiftKey) return
    const row = cell.parentElement
    if (!(row instanceof HTMLTableRowElement) || row.parentElement !== event.currentTarget) return
    const index = row.sectionRowIndex
    if (event.ctrlKey || event.metaKey) {
        if (event.key.toLowerCase() !== "c" || window.getSelection()?.isCollapsed === false) return
        event.preventDefault()
        const column = columns[Number(cell.dataset.copyColumn)]
        if (rows[index] && column && !event.repeat) {
            void write(copyCellText(rows[index], column, lookup, decisions?.get(column.field)?.[index], snapshotAt), "已复制单元格")
        }
        return
    }
    const { cellIndex } = cell
    const next = {
        ArrowLeft: row.cells[cellIndex - 1],
        ArrowRight: row.cells[cellIndex + 1],
        ArrowUp: event.currentTarget.rows[index - 1]?.cells[cellIndex],
        ArrowDown: event.currentTarget.rows[index + 1]?.cells[cellIndex],
    }
    if (!Object.hasOwn(next, event.key)) return
    const target = next[event.key as keyof typeof next]
    if (!target?.hasAttribute("tabindex")) return
    event.preventDefault()
    target.focus()
}
