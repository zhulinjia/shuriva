import type { TableFormatOptions } from "@shared/schemas/workspace-blocks/table-format"
import type { WorkspaceCellValue, WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { displayValue } from "../../shared/display-value.js"
import { displayTimestamp, formatNumber, relativeTime, secondsText } from "../../shared/scalar.js"

export { rowHighlightClass } from "./conditions.js"

// No automatic image fetches or arbitrary URL schemes. File columns are always inert.
export function safeCellHref(value: unknown, format: TableFormatOptions["format"]) {
    if (typeof value !== "string" || value.length > 2048) return
    if (format === "email") {
        return /^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/.test(value) ? "mailto:" + value : undefined
    }
    if (format === "phone") {
        return /^\+?[0-9][0-9 ()-]{3,23}$/.test(value) ? "tel:" + value.replace(/[^+0-9]/g, "") : undefined
    }
    if (format !== "link" && format !== "image" && format !== "avatar") return
    if (!/^https?:\/\/[^/\\\s]/i.test(value) || /[\s\\\p{Cc}\p{Cf}]/u.test(value)) return
    try {
        const url = new URL(value)
        if (!url.username && !url.password && ["http:", "https:"].includes(url.protocol)) return url.href
    } catch {
        return
    }
}

export function dictionaryEntry(value: unknown, column?: TableFormatOptions) {
    if (value == null || typeof value === "object") return
    return column?.dictionary?.find((item) => String(item.value) === String(value))
}

export function tagValues(value: WorkspaceCellValue) {
    if (Array.isArray(value) && value.every((item) => item !== null && typeof item !== "object")) return value.map(String)
    if (typeof value === "string" && value.length <= 4096) return value.split(/[,，]/).map((v) => v.trim()).filter(Boolean)
    return []
}

function jsonText(value: WorkspaceCellValue, pretty: boolean) {
    try {
        if (typeof value === "string") {
            // Re-encoding JSON text can round IDs or remove duplicate keys. Preserve the original payload.
            if (value.length > 65_536 || /\d{16}/.test(value)) return value
            const json = JSON.parse(value)
            if (JSON.stringify(json) !== value.replace(/\s/g, "")) return value
            return JSON.stringify(json, null, pretty ? 2 : 0)
        }
        return JSON.stringify(value, null, pretty ? 2 : 0)
    } catch {
        return typeof value === "string" ? value : "内容过大，无法显示"
    }
}

function booleanText(value: WorkspaceCellValue) {
    if (value === true || value === 1 || value === "1" || value === "true") return "是"
    if (value === false || value === 0 || value === "0" || value === "false") return "否"
}

export function formatCellText(
    value: WorkspaceCellValue | undefined,
    column: TableFormatOptions = {},
    _row?: WorkspaceQueryRow,
    now = Date.now(),
): string {
    if (value == null) return displayValue(value)
    if (column.format === "maskedPhone") {
        const digits = String(value).replace(/[ ()-]/g, "")
        const parts = /^(\+?\d{1,6})\d{4}(\d{4})$/.exec(digits)
        return parts ? parts[1] + "****" + parts[2] : "****"
    }
    const mapping = dictionaryEntry(value, column)
    if (mapping) return mapping.label
    const raw = typeof value === "object" ? jsonText(value, false) : displayValue(value)
    switch (column.format) {
        case "date":
        case "datetimeMinute":
        case "datetime": return displayTimestamp(value, column)?.text ?? raw
        case "duration": return secondsText(value) ?? raw
        case "relativeTime": return relativeTime(value, now) ?? raw
        case "boolean": return booleanText(value) ?? raw
        case "currency":
        case "number":
        case "percent":
        case "progress": return formatNumber(value, column) ?? raw
        case "json": return jsonText(value, true)
        case "tags": return tagValues(value).join("、") || raw
        default: return raw
    }
}
