import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { nodeId } from "@shared/workspace-layout"
import type { LayoutContainer, LayoutNode } from "@shared/schemas/workspace-blocks/layout"

// The basis only decides when to wrap. Once a row is known, distribute all its
// available space by weight, independently of content or the type of each block.
function rows(nodes: LayoutNode[], container: LayoutContainer, width: number, gap: number) {
    const result: LayoutNode[][] = []
    let used = 0
    for (const node of nodes) {
        let row = result.at(-1)
        // Use a readable card width for automatic wrapping only. Narrower rows still fill the container.
        const basis = node.basis ?? 200
        if (!row || container.direction === "vertical" || container.wrap !== false && used + gap + basis > width) {
            row = []
            result.push(row)
            used = 0
        }
        used += (row.length ? gap : 0) + basis
        row.push(node)
    }
    return result
}

function useFlowWidth(horizontal: boolean) {
    const ref = useRef<HTMLDivElement>(null)
    const [width, setWidth] = useState(Infinity)
    useLayoutEffect(() => {
        const element = ref.current
        if (!horizontal || !element) return
        setWidth(element.getBoundingClientRect().width)
        const observer = new ResizeObserver(([entry]) => {
            if (entry) setWidth(entry.contentRect.width)
        })
        observer.observe(element)
        return () => observer.disconnect()
    }, [horizontal])
    return { ref, width }
}

export function LayoutFlow({ container, visible, filters, children }: {
    container: LayoutContainer
    visible: (node: LayoutNode) => boolean
    filters?: ReactNode
    children: (node: LayoutNode) => ReactNode
}) {
    const { id, direction, align, gap = 16, filtersBeforeId, wrap } = container
    const horizontal = direction === "horizontal"
    const { ref, width } = useFlowWidth(horizontal && wrap !== false)
    // A hidden anchor keeps its place in the layout. The shared filters always
    // remain on the canvas, outside any tab, sheet, or collapsed section.
    const anchor = filtersBeforeId === null ? container.children.length :
        filtersBeforeId === undefined ? 0 : container.children.findIndex(node => nodeId(node) === filtersBeforeId)
    function renderRows(nodes: LayoutNode[]) {
        return rows(nodes.filter(visible), container, width, gap).map(row => {
            const unit = Math.max(...row.map(node => node.weight ?? 1))
            const columns = row.map(node => `minmax(0, ${(node.weight ?? 1) / unit}fr)`)
            return <div key={nodeId(row[0]!)} data-layout-row="" className="grid min-w-0"
                style={{ gap, gridTemplateColumns: columns.join(" "), alignItems: horizontal ? align : undefined }}>
                {row.map(node => <div key={nodeId(node)} data-layout-node={nodeId(node)}
                    className="grid min-w-0 max-w-full grid-cols-1 gap-3 wrap-anywhere"
                    style={{ height: node.height, overflow: node.height ? "auto" : undefined, justifySelf: horizontal ? undefined : align }}>
                    {children(node)}
                </div>)}
            </div>
        })
    }
    return <div ref={ref} data-workspace-grid-scope={id} className="grid min-w-0 grid-cols-1" style={{ gap, height: container.height }}>
        {filters && renderRows(container.children.slice(0, anchor))}
        {filters}
        {renderRows(filters ? container.children.slice(anchor) : container.children)}
    </div>
}
