import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { ChevronDown, ChevronUp, Copy, Maximize2, Minimize2, WrapText } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { formatViewerJson } from "./viewer-json"

type ViewerProps = {
    title: string
    text: string
    autoJson: boolean
    onClose: () => void
    onCopy: () => void
    feedback?: ReactNode
}

// Limit the text and number of colored spans mounted at once. Search still covers the entire value.
const pageSize = 16 * 1024

function section(text: string, formatted: ReturnType<typeof formatViewerJson>, start: number, end: number) {
    if (!formatted) return text.slice(start, end)
    const nodes: ReactNode[] = []
    let cursor = start
    for (const span of formatted.spans) {
        if (span.start >= end) break
        if (span.end <= start) continue
        if (cursor < span.start) nodes.push(text.slice(cursor, span.start))
        cursor = Math.min(span.end, end)
        nodes.push(<span key={span.start} className={span.color}>{text.slice(Math.max(span.start, start), cursor)}</span>)
    }
    nodes.push(text.slice(cursor, end))
    return nodes
}

function findMatches(text: string, query: string, index: number) {
    let count = 0
    let match: number | undefined
    if (query) {
        for (let at = text.indexOf(query); at !== -1; at = text.indexOf(query, at + query.length)) {
            if (count === index) match = at
            count++
        }
    }
    return { count, match }
}

export function ContentViewer({ title, text, autoJson, onClose, onCopy, feedback }: ViewerProps) {
    const json = useMemo(() => formatViewerJson(text), [text])
    const [asJson, setAsJson] = useState(autoJson && !!json)
    const [expanded, setExpanded] = useState(false)
    const [wrap, setWrap] = useState(true)
    const [query, setQuery] = useState("")
    const [index, setIndex] = useState(0)
    const [page, setPage] = useState(0)
    const mark = useRef<HTMLElement>(null)
    const formatted = asJson ? json : undefined
    const value = formatted?.text ?? text
    const { count, match } = findMatches(value, query, index)
    const pages = Math.ceil(value.length / pageSize)
    const current = match === undefined ? page : Math.floor(match / pageSize)
    function boundary(offset: number) {
        const code = value.charCodeAt(offset)
        return code >= 0xdc00 && code <= 0xdfff ? offset - 1 : offset
    }
    const start = boundary(current * pageSize)
    const end = boundary((current + 1) * pageSize)
    const resize = expanded ? "还原" : "最大化"
    function move(delta: number) {
        if (count) setIndex((index + delta + count) % count)
    }
    function changePage(next: number) {
        setPage(next)
        setIndex(0)
        setQuery("")
    }
    useLayoutEffect(() => {
        mark.current?.scrollIntoView({ block: "center", inline: "nearest" })
    }, [match, query, wrap, expanded, asJson])

    return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
        <DialogContent className={"flex min-w-0 flex-col gap-3 overflow-auto " + (expanded
            ? "h-dvh max-w-none rounded-none sm:max-w-none" : "h-[78dvh] sm:max-w-4xl")}>
            <DialogTitle className="truncate pr-16 leading-5">{title}</DialogTitle>
            <Button type="button" size="icon-sm" variant="ghost" className="absolute top-2 right-10"
                aria-label={resize} title={resize} onClick={() => setExpanded(!expanded)}>
                {expanded ? <Minimize2 /> : <Maximize2 />}
            </Button>
            <div className="flex flex-wrap items-center gap-2">
                <div className="flex rounded-lg bg-muted p-0.5">
                    {[false, true].map(mode => <Button key={String(mode)} type="button" size="sm" variant="ghost"
                        aria-pressed={mode === asJson} className="aria-pressed:bg-card aria-pressed:shadow-xs"
                        onClick={() => { setAsJson(mode); setIndex(0); setPage(0) }}>
                        {mode ? "JSON" : "文本"}
                    </Button>)}
                </div>
                <div className="flex min-w-0 basis-52 flex-1 items-center gap-1">
                    <Input type="search" aria-label="搜索内容" placeholder="搜索内容" value={query}
                        onChange={event => { setQuery(event.target.value); setIndex(0); setPage(current) }}
                        onKeyDown={event => {
                            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                                event.preventDefault()
                                move(event.shiftKey ? -1 : 1)
                            }
                        }} />
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums" aria-live="polite">
                        {query && (count ? (index + 1) + "/" + count : "无匹配")}
                    </span>
                    <Button type="button" size="icon-sm" variant="ghost" aria-label="上一个匹配"
                        disabled={count < 2} onClick={() => move(-1)}><ChevronUp /></Button>
                    <Button type="button" size="icon-sm" variant="ghost" aria-label="下一个匹配"
                        disabled={count < 2} onClick={() => move(1)}><ChevronDown /></Button>
                </div>
                <Button type="button" size="sm" variant={wrap ? "secondary" : "ghost"}
                    aria-pressed={wrap} onClick={() => setWrap(!wrap)}><WrapText />自动换行</Button>
                <Button type="button" size="sm" variant="outline" title="复制单元格内容" onClick={onCopy}><Copy />复制</Button>
            </div>
            {feedback}
            {asJson && !formatted && <p className="text-sm text-destructive" role="alert">JSON 格式无效，当前显示文本。</p>}
            <pre key={current} tabIndex={0} className={"min-h-24 flex-1 overflow-auto rounded-lg border bg-muted/30 p-3 font-mono text-sm leading-6 select-text "
                + (wrap ? "whitespace-pre-wrap wrap-anywhere" : "whitespace-pre")}>
                {match === undefined ? section(value, formatted, start, end) : <>
                    {section(value, formatted, start, match)}
                    <mark ref={mark} className="bg-amber-300 text-black">{query}</mark>
                    {section(value, formatted, match + query.length, end)}
                </>}
            </pre>
            {pages > 1 && <div className="flex items-center justify-end gap-2 text-xs tabular-nums">
                <Button type="button" size="xs" variant="outline" disabled={!current} onClick={() => changePage(current - 1)}>上段</Button>
                {current + 1} / {pages}
                <Button type="button" size="xs" variant="outline" disabled={current + 1 >= pages} onClick={() => changePage(current + 1)}>下段</Button>
            </div>}
        </DialogContent>
    </Dialog>
}
