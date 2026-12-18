import { useState } from "react"
import { Button } from "@/components/ui/button"
import { autoFoldAt, chunkSize, textChunk, textPreview } from "./text-preview"
import { ArrowDown, ArrowUp, Check, ExternalLink, FileText, Image, Star, TriangleAlert } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import type { WorkspaceTableColumn } from "@shared/schemas/workspace"
import type { TableFormatOptions, TableTone } from "@shared/schemas/workspace-blocks/table-format"
import type { WorkspaceCellValue, WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { matchingRule, toneClasses } from "./conditions"
import { dictionaryEntry, formatCellText, safeCellHref, tagValues } from "./format-value"
import { displayTimestamp } from "../../shared/scalar"

const badgeColors = [
    "border-chart-1/35 bg-chart-1/20 dark:bg-chart-1/35",
    "border-chart-2/35 bg-chart-2/20 dark:bg-chart-2/35",
    "border-chart-3/35 bg-chart-3/20 dark:bg-chart-3/35",
    "border-chart-4/35 bg-chart-4/20 dark:bg-chart-4/35",
    "border-chart-5/35 bg-chart-5/20 dark:bg-chart-5/35",
]

function badgeColor(text: string) {
    // The last digit keeps consecutive identifiers distinct, even beyond the safe integer range.
    if (/\d$/.test(text)) return badgeColors[Number(text.at(-1)) % badgeColors.length]
    let hash = 0
    for (let index = 0; index < text.length; index++) hash = (hash * 33 + text.charCodeAt(index)) >>> 0
    return badgeColors[hash % badgeColors.length]
}

function badge(text: string, color?: TableTone) {
    const palette = color ? toneClasses[color] : badgeColor(text)
    return <Badge variant="outline" className={`h-auto max-w-full whitespace-normal wrap-anywhere ${palette}`}>{text}</Badge>
}

function Expandable({ text, json }: { text: string; json: boolean }) {
    const [current, setCurrent] = useState(0)
    if (!json && text.length <= 80) return text
    const pages = Math.ceil(text.length / chunkSize)
    const page = Math.min(current, pages - 1)
    return (
        <details onToggle={(event) => { if (!event.currentTarget.open) setCurrent(0) }}>
            <summary className="cursor-pointer break-all">{textPreview(text)}</summary>
            {pages > 1 && (
                <div className="flex flex-wrap items-center gap-1 py-1 text-xs">
                    <Button type="button" variant="outline" size="xs" disabled={page <= 0} onClick={() => setCurrent(page - 1)}>上段</Button>
                    <span aria-live="polite">{page + 1} / {pages}</span>
                    <Button type="button" variant="outline" size="xs" disabled={page + 1 >= pages} onClick={() => setCurrent(page + 1)}>下段</Button>
                </div>
            )}
            <pre key={page} className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-xs">{textChunk(text, page)}</pre>
        </details>
    )
}

function renderLink(value: WorkspaceCellValue, format: TableFormatOptions["format"], fallback: string) {
    const href = safeCellHref(value, format)
    if (!href) return fallback
    const media = format === "image" || format === "avatar"
    const external = media || format === "link"
    const text = media ? (format === "image" ? "查看图片" : "查看头像") + " · " + new URL(href).hostname : format === "link" ? href : fallback
    return (
        <a
            href={href}
            title={href}
            rel="noopener noreferrer nofollow"
            target={external ? "_blank" : undefined}
            referrerPolicy="no-referrer"
            className="inline-flex max-w-full items-center gap-1 text-primary underline underline-offset-2"
        >
            {media && <Image className="size-3.5 shrink-0" aria-hidden />}
            <span className="truncate">{text}</span>
            {external && <ExternalLink className="size-3 shrink-0" aria-hidden />}
        </a>
    )
}

function renderContent(value: WorkspaceCellValue, options: TableFormatOptions, color?: TableTone) {
    const { format } = options
    const mapped = dictionaryEntry(value, options)
    if (!mapped && typeof value === "string" && (format === "date" || format === "datetime" || format === "datetimeMinute")) {
        const time = displayTimestamp(value, options)
        if (time) return <time dateTime={time.dateTime} title={value} className="whitespace-nowrap tabular-nums">{time.text}</time>
    }
    const text = formatCellText(value, options)
    if (value == null) return text
    if (mapped) return format === "badge" || mapped.color ? badge(text, color ?? mapped.color) : text
    if (text.length > autoFoldAt && !safeCellHref(value, format)) return <Expandable key={text} text={text} json={false} />
    if (format === "badge" && typeof value !== "object" && text.trim()) return badge(text, color)
    if (format === "json" || format === "longText") return <Expandable key={text} text={text} json={format === "json"} />
    if (format === "tags") {
        const tags = tagValues(value)
        if (tags.length > 20) return <Expandable key={text} text={text} json={false} />
        if (tags.length) return <span className="flex flex-wrap gap-1">{tags.map((tag, i) => <span key={i}>{badge(tag, color)}</span>)}</span>
    }
    if (format === "color" && /^#(?:[a-f\d]{3}|[a-f\d]{6}|[a-f\d]{8})$/i.test(text)) {
        return (
            <span className="inline-flex items-center gap-2">
                <span aria-hidden className="size-3 rounded-sm border" style={{ backgroundColor: text }} />{text}
            </span>
        )
    }
    if (format === "progress" || format === "rating") {
        const numeric = (typeof value === "number" || (typeof value === "string" && /^\d+(\.\d+)?$/.test(value))) ? Number(value) : NaN
        if (format === "progress" && numeric >= 0 && numeric <= 100) {
            return <span className="inline-flex max-w-full items-center gap-1"><progress className="h-2 w-16 min-w-0" aria-label={text} value={numeric} max={100} />{text}</span>
        }
        if (format === "rating" && numeric >= 0 && numeric <= 5) {
            return <span className="inline-flex items-center gap-1"><Star aria-hidden className="size-3.5 fill-yellow-400 text-yellow-600" />{text} / 5</span>
        }
    }
    if (format === "link" || format === "image" || format === "avatar" || format === "email" || format === "phone") {
        return renderLink(value, format, text)
    }
    if (format === "file") return <span className="inline-flex max-w-full items-center gap-1"><FileText aria-hidden className="size-4 shrink-0" />{text}</span>
    return text
}

const icons = { check: Check, up: ArrowUp, down: ArrowDown, alert: TriangleAlert }

export function WorkspaceTableValue({ value, format, column, row }: {
    value: WorkspaceCellValue
    format: WorkspaceTableColumn["format"]
    column?: WorkspaceTableColumn
    row?: WorkspaceQueryRow
}) {
    const options: TableFormatOptions = column ?? { format }
    const rule = matchingRule(value, options, row)
    const content = renderContent(value, options, rule?.color)
    if (!rule) return content
    const Icon = rule.icon && icons[rule.icon]
    return (
        <div className={`rounded px-1.5 py-0.5 ${toneClasses[rule.color]} ${rule.bold ? "font-semibold" : ""}`}>
            {Icon && <Icon className="mr-1 inline size-3.5" aria-hidden />}
            {content}
        </div>
    )
}
