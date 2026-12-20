import { autoFoldAt, textPreview } from "../cells/text-preview.js"
import type { WorkspaceQuery, WorkspaceTableColumn } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { indexLookupFields } from "../../shared/lookup-fields.js"
import { cellContent, displayPage, type CellDecision, type DisplayPage } from "../cells/display-page.js"
import { dictionaryEntry, formatCellText, safeCellHref, tagValues } from "../cells/format-value.js"

export type CopyOptions = {
    fields: readonly string[]
    columns: readonly WorkspaceTableColumn[]
    lookup?: WorkspaceQuery["lookup"]
    rows: readonly WorkspaceQueryRow[]
    decisions?: DisplayPage
    snapshotAt?: number
}
type Lookup = ReturnType<typeof indexLookupFields>
export type CopyResult = { text: string } | { error: string }

const tooLong = { error: "复制内容过长，请减少所选行或可见列。" }
const unavailable = { error: "选中内容已变化，请重新选择。" }
const maxCell = 32_767
const maxBytes = 1024 * 1024

// Plain text pasted into spreadsheets still recognizes quotes, formulas and row/column breaks.
function protect(text: string) {
    const cleaned = text.replace(/[\p{Cc}\u2028\u2029]/gu, " ")
    return /^[\s\p{Cf}]*["=+@＝＋－＠-]/u.test(cleaned) ? "'" + cleaned : cleaned
}

function inheritedText(row: WorkspaceQueryRow, column: WorkspaceTableColumn, now?: number) {
    const { field, format } = column
    const value = row[field]
    const text = formatCellText(value, column, row, now)
    if (value == null || dictionaryEntry(value, column)) return text
    if (format === "image" || format === "avatar" || format === "link") {
        const href = safeCellHref(value, format)
        if (href) {
            if (format === "link") return href
            return (format === "image" ? "查看图片" : "查看头像") + " · " + new URL(href).hostname
        }
    }
    if (format === "rating") {
        const numeric = typeof value === "number" || (typeof value === "string" && /^\d+(\.\d+)?$/.test(value)) ? Number(value) : NaN
        if (numeric >= 0 && numeric <= 5) return text + " / 5"
    }
    const expandable = text.length > autoFoldAt || format === "json" || format === "longText" || (format === "tags" && tagValues(value).length > 20)
    if (expandable) return textPreview(text)
    return text
}

export function copyCellText(row: WorkspaceQueryRow, column: WorkspaceTableColumn, lookup: Lookup, decision?: CellDecision, now?: number): CopyResult {
    if (column.hidden || !Object.hasOwn(row, column.field)) return unavailable
    const content = cellContent(row, column, lookup, decision)
    if (content.kind === "error") return { error: "选中内容处理失败，无法复制。" }
    const text = protect(content.kind === "text" ? content.value : inheritedText(row, column, now))
    return text.length > maxCell ? tooLong : { text }
}

export function copySelectedText(options: CopyOptions, indexes: readonly number[]): CopyResult {
    const { fields, lookup, rows } = options
    const visible = options.columns.filter((column) => !column.hidden)
    if (!visible.length || visible.some(({ field }) => !fields.includes(field))) return unavailable
    if (!indexes.length || indexes.length > rows.length || rows.length > 200
        || new Set(indexes).size !== indexes.length) return unavailable
    const markers = indexLookupFields(fields, lookup)
    const decisions = options.decisions ?? displayPage(visible, rows, lookup, undefined, fields)
    const headers = visible.map(({ field, label }) => protect(label ?? field))
    if (headers.some((header) => header.length > maxCell)) return tooLong
    const lines = [headers.join("\t")]
    const encoder = new TextEncoder()
    let bytes = encoder.encode(lines[0]).length
    for (const index of [...indexes].sort((a, b) => a - b)) {
        const row = rows[index]
        if (!Number.isInteger(index) || !row) return unavailable
        const cells: string[] = []
        for (const column of visible) {
            const result = copyCellText(row, column, markers, decisions.get(column.field)?.[index], options.snapshotAt)
            if ("error" in result) return result
            bytes += 1 + encoder.encode(result.text).length
            if (bytes > maxBytes) return tooLong
            cells.push(result.text)
        }
        lines.push(cells.join("\t"))
    }
    return { text: lines.join("\n") }
}
