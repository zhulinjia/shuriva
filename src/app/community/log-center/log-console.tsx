import { useLayoutEffect, useRef } from "react"
import { useVirtualizer } from "@tanstack/react-virtual"
import { LogRow } from "./log-details"
import type { LogLine } from "./log-lines"

export function LogConsole({ lines, workspace, thread }: {
    lines: LogLine[]
    workspace: string
    thread?: (id: string) => void
}) {
    "use no memo"
    const viewport = useRef<HTMLDivElement>(null)
    // oxlint-disable-next-line react/incompatible-library -- This non-memoized component alone owns the mutable virtualizer.
    const virtual = useVirtualizer<HTMLDivElement, HTMLLIElement>({
        count: lines.length,
        getScrollElement: () => viewport.current,
        getItemKey: index => lines[index].key,
        estimateSize: () => 28,
        overscan: 8,
        anchorTo: "end",
        followOnAppend: true,
        directDomUpdates: true,
    })
    useLayoutEffect(() => {
        const element = viewport.current
        if (!element) return
        virtual.scrollToEnd()
        // A narrower viewport reflows measured rows. Keep readers at the end only if they were following it.
        let following = true
        const track = () => { following = virtual.isAtEnd(2) }
        const observer = new ResizeObserver(() => {
            if (following) virtual.scrollToEnd()
        })
        element.addEventListener("scroll", track)
        observer.observe(element)
        return () => {
            observer.disconnect()
            element.removeEventListener("scroll", track)
        }
    }, [virtual])
    return <div ref={viewport} role="region" aria-label="日志控制台" tabIndex={0}
        className="@container min-h-0 flex-1 overflow-auto overscroll-contain bg-slate-950 font-mono text-slate-200 select-text focus-visible:-outline-offset-2 focus-visible:outline-sky-400 [color-scheme:dark] [overflow-anchor:none]">
        <ol ref={virtual.containerRef} aria-label="日志事件" className="relative w-full">
            {virtual.getVirtualItems().map(row => {
                const line = lines[row.index]
                return <li key={row.key} data-index={row.index} ref={virtual.measureElement}
                    aria-posinset={row.index + 1} aria-setsize={lines.length} className="absolute top-0 left-0 w-full">
                    <LogRow line={line} workspace={workspace} thread={thread} />
                </li>
            })}
        </ol>
    </div>
}
