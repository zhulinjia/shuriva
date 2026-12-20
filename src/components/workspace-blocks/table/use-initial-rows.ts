import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { flushSync } from "react-dom"

// Large pages reserve their full scroll range. Mount the viewport first, then
// fill in missing rows without ever removing a mounted cell or its local state.
export const largePageCells = 5600
const batchCells = 700

function reveal(current: Set<number> | null, rows: number, start: number, count: number) {
    if (!current) return null
    const next = new Set(current)
    for (let i = start; i < Math.min(start + count, rows); i++) next.add(i)
    return next.size === rows ? null : next
}

// A scrollbar jump can leave more than one batch in view. Fill the
// destination before resuming the normal page order.
function revealBatch(current: Set<number> | null, rows: number, count: number, gap: number | undefined, end: boolean) {
    if (!current) return null
    if (end && !current.has(rows - 1)) return reveal(current, rows, Math.max(0, rows - count), count)
    if (gap !== undefined && !current.has(gap)) return reveal(current, rows, gap, count)
    let start = 0
    while (current.has(start)) start++
    return reveal(current, rows, start, count)
}

// Very small batches repeat the fixed costs of each frame too often.
function minimumBatch(limit: number) {
    return Math.ceil(limit * 2 / 3)
}

type Batch = { start: number; count: number }

// Include the browser's layout and paint cost between callbacks, not just
// React's commit time. Leave headroom when recovering from a slow frame.
function nextBatch(previous: Batch | null, limit: number): Batch {
    const start = performance.now()
    if (!previous) return { start, count: limit }
    const elapsed = start - previous.start
    let count = previous.count
    if (elapsed > 50) count--
    else if (elapsed < 40) count++
    return { start, count: Math.min(limit, Math.max(minimumBatch(limit), count)) }
}

function navigationRow(table: HTMLTableElement, target: HTMLElement, event: KeyboardEvent) {
    const backTab = event.key === "Tab" && event.shiftKey
    if (!table.contains(target)) {
        // Moving backwards from the selection bar or pager must enter the real last row.
        if (backTab && table.closest("section")?.contains(target) &&
            (table.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING)) {
            return table.tBodies[0]?.lastElementChild
        }
        return
    }
    if (event.key !== "Tab" && event.key !== "ArrowDown" && event.key !== "ArrowUp") return
    const row = target.closest("tr")
    return backTab || event.key === "ArrowUp" ? row?.previousElementSibling : row?.nextElementSibling
}

function listenForShortcuts(table: HTMLTableElement, finish: () => void, showRow: (index: number) => void) {
    // Native find, page selection, print and fit-to-content need the complete
    // DOM synchronously. Ordinary keyboard navigation only needs its neighbour.
    const fit = (event: Event) => {
        if (event.target instanceof Element && table.contains(event.target) && event.target.closest('[role="separator"]')) finish()
    }
    const keyDown = (event: KeyboardEvent) => {
        const target = event.target
        if (!(target instanceof HTMLElement)) return
        if (event.ctrlKey || event.metaKey) {
            const key = event.key.toLowerCase()
            if (key === "f" || key === "p" || (key === "a" && !target.isContentEditable && !target.closest("input,textarea"))) finish()
            return
        }
        if (event.key === "Enter") return fit(event)
        const next = navigationRow(table, target, event)
        if (next instanceof HTMLTableRowElement && next.hasAttribute("data-pending-row")) {
            showRow(next.sectionRowIndex)
        }
    }
    const header = table.tHead
    window.addEventListener("beforeprint", finish)
    window.addEventListener("keydown", keyDown, true)
    header?.addEventListener("dblclick", fit, true)
    return () => {
        window.removeEventListener("beforeprint", finish)
        window.removeEventListener("keydown", keyDown, true)
        header?.removeEventListener("dblclick", fit, true)
    }
}

function visibleGap(section: HTMLTableSectionElement, viewport: HTMLElement) {
    const bounds = viewport.getBoundingClientRect()
    for (const row of section.querySelectorAll<HTMLTableRowElement>("tr[data-pending-row]")) {
        const rect = row.getBoundingClientRect()
        if (rect.top >= bounds.bottom) break
        if (rect.bottom > bounds.top) return row.sectionRowIndex
    }
}

function listenForScroll(viewport: HTMLElement, onScroll: (bottom: number | null) => void) {
    // The compositor can finish a wheel jump using the previous frame's
    // shorter scroll range. The wheel event may arrive before or after the
    // movement, so never add the same delta to an already advanced position.
    let previousTop = 0
    let jump = false
    const wheel = (event: WheelEvent) => {
        jump = !event.defaultPrevented && !event.ctrlKey && !event.shiftKey && event.deltaMode === 0 &&
            event.deltaY > 0 && Math.min(previousTop, viewport.scrollTop) + event.deltaY >= viewport.scrollHeight - viewport.clientHeight
    }
    const scroll = () => {
        const { scrollTop, scrollHeight, clientHeight } = viewport
        const atEnd = scrollHeight - scrollTop - clientHeight <= 1 || (jump && scrollTop > previousTop)
        onScroll(scrollTop > 0 && atEnd ? scrollTop : null)
        previousTop = scrollTop
        jump = false
    }
    viewport.addEventListener("wheel", wheel, { passive: true })
    viewport.addEventListener("scroll", scroll, { passive: true })
    return () => {
        viewport.removeEventListener("wheel", wheel)
        viewport.removeEventListener("scroll", scroll)
    }
}

export function useInitialRows(rows: number, columns: number, enabled: boolean) {
    const body = useRef<HTMLTableSectionElement>(null)
    const lastBottom = useRef<number | null>(null)
    const scrolling = useRef(false)
    const pace = useRef<Batch | null>(null)
    const batch = Math.max(1, Math.floor(batchCells / Math.max(columns, 1)))
    const [previousRows, setPreviousRows] = useState(rows)
    const [mounted, setMounted] = useState(() => {
        // The header and controls share the first commit with the first rows.
        return enabled ? reveal(new Set(), rows, 0, minimumBatch(batch)) : null
    })
    if (previousRows !== rows) {
        setPreviousRows(rows)
        // Returning from a short final page can add nearly a full page of cells.
        // Keep existing rows mounted. Empty revalidation keeps its saved scroll geometry.
        if (enabled && !mounted && previousRows > 0 && (rows - previousRows) * columns > largePageCells) {
            setMounted(reveal(new Set(), rows, 0, Math.max(previousRows, minimumBatch(batch))))
        }
    }
    const pending = enabled && mounted !== null && mounted.size < rows
    if (!pending && mounted) setMounted(null)

    // Wrapping and badges can make the real rows taller than the reserved
    // space. Honour a jump to the end only while the user stays at the bottom.
    useLayoutEffect(() => {
        const previous = lastBottom.current
        if (previous === null) return
        const viewport = body.current?.closest("table")?.parentElement
        // An upward scroll can precede delivery of its scroll event.
        if (!viewport || viewport.scrollTop < previous - 1) {
            lastBottom.current = null
            return
        }
        viewport.scrollTop = viewport.scrollHeight
        lastBottom.current = pending ? viewport.scrollTop : null
    }, [mounted, pending])

    useEffect(() => {
        if (!pending) {
            pace.current = null
            return
        }
        const frame = requestAnimationFrame(() => {
            pace.current = nextBatch(pace.current, batch)
            const { count } = pace.current
            const section = body.current
            const viewport = section?.closest("table")?.parentElement
            const gap = scrolling.current && section && viewport ? visibleGap(section, viewport) : undefined
            if (gap === undefined) scrolling.current = false
            const end = lastBottom.current !== null
            setMounted(current => revealBatch(current, rows, count, gap, end))
        })
        return () => cancelAnimationFrame(frame)
    }, [pending, mounted, rows, batch])

    useLayoutEffect(() => {
        if (!pending) return
        const section = body.current
        const table = section?.closest("table")
        const viewport = table?.parentElement
        if (!section || !table || !viewport) return

        const unsubscribe = listenForShortcuts(table, () => {
            // A native find/print can arrive in the same task as scrolling up.
            // Check before scroll anchoring adjusts the offset for new row heights.
            if (lastBottom.current !== null && viewport.scrollTop < lastBottom.current - 1) lastBottom.current = null
            flushSync(() => setMounted(null))
        }, index => flushSync(() => setMounted(current => reveal(current, rows, index, 1))))
        const stopScroll = listenForScroll(viewport, bottom => {
            lastBottom.current = bottom
            scrolling.current = true
        })
        return () => {
            unsubscribe()
            stopScroll()
        }
    }, [pending, rows])

    return { body, mounted: pending ? mounted : null }
}
