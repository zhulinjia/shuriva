import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import type { WorkspaceTableColumn as Column } from "@shared/schemas/workspace"
import { tableGeometry } from "./columns/geometry"

function useBodyHeight(container: RefObject<HTMLDivElement | null>, empty: boolean) {
    const height = useRef(0)
    useLayoutEffect(() => {
        const body = container.current?.querySelector("tbody")
        if (!body) return
        if (empty) {
            // Set the layout variable only on an empty body so cells never inherit it.
            body.style.setProperty("--last-body-height", height.current + "px")
            return () => { body.style.removeProperty("--last-body-height") }
        }
        const observer = new ResizeObserver(([entry]) => {
            if (entry) height.current = entry.contentRect.height
        })
        observer.observe(body)
        return () => observer.disconnect()
    }, [container, empty])
}

export function useTableViewport(visible: readonly Column[], leading: boolean, actions: boolean, empty: boolean, pageKey?: string) {
    const container = useRef<HTMLDivElement>(null)
    const [width, setWidth] = useState(0)
    useEffect(() => {
        const element = container.current
        if (!element) return
        const observer = new ResizeObserver(() => {
            const next = element.clientWidth
            // A wide table often keeps the same column sizes and pinned offsets as its viewport changes.
            setWidth((current) => {
                if (next === current) return current
                const before = tableGeometry(visible, current, leading, actions)
                const after = tableGeometry(visible, next, leading, actions)
                if (before.width !== after.width || (actions && before.stickyActions !== after.stickyActions)) return next
                const moved = before.slots.some(({ left, right }, i) =>
                    left !== after.slots[i]?.left || right !== after.slots[i]?.right)
                return moved ? next : current
            })
        })
        observer.observe(element)
        return () => observer.disconnect()
    }, [visible, leading, actions])
    useBodyHeight(container, empty)
    // Keep horizontal position, and only return to the top when the replacement page is visible.
    const previousPage = useRef(pageKey)
    useLayoutEffect(() => {
        // A newly mounted scroll container already starts at zero. Writing
        // scrollTop here would force layout of the entire first batch.
        if (previousPage.current === pageKey) return
        previousPage.current = pageKey
        const viewport = container.current?.querySelector('[data-slot="table-container"]')
        if (viewport) viewport.scrollTop = 0
    }, [container, pageKey])
    return { container, width }
}
