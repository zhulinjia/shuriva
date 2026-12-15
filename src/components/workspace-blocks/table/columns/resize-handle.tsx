import { useRef } from "react"
import { clampWidth, maxWidth, minWidth } from "./preferences"

function fitWidth(handle: HTMLElement, label: string) {
    const th = handle.closest("th")
    const table = handle.closest("table")
    const canvas = document.createElement("canvas").getContext("2d")
    if (!th || !table || !canvas) return
    canvas.font = getComputedStyle(th).font
    let width = canvas.measureText(label).width + 54
    for (const row of Array.from(table.tBodies[0]?.rows ?? [])) {
        const cell = row.cells[th.cellIndex]
        if (!cell || cell.colSpan !== 1) continue
        canvas.font = getComputedStyle(cell).font
        const value = cell.innerText
        width = Math.max(width, value.length > 256 ? maxWidth : canvas.measureText(value).width + 38)
        if (width >= maxWidth) break
    }
    return clampWidth(Math.ceil(width))
}

export function ResizeHandle({ label, width, change }: { label: string; width: number; change: (width: number) => void }) {
    const start = useRef<number | null>(null)
    const guide = useRef<HTMLSpanElement>(null)
    function cancel() {
        start.current = null
        guide.current?.style.removeProperty("transform")
    }
    function fit(handle: HTMLElement) {
        const next = fitWidth(handle, label)
        if (next !== undefined) change(next)
    }
    return (
        <span
            role="separator"
            aria-orientation="vertical"
            aria-label={"调整列宽 " + label}
            aria-valuemin={minWidth}
            aria-valuemax={maxWidth}
            aria-valuenow={clampWidth(width)}
            title="拖动或按方向键调整列宽，双击或按回车适应内容"
            tabIndex={0}
            draggable={false}
            className="group/resize absolute inset-y-0 right-0 flex w-2 touch-none cursor-col-resize items-center justify-center outline-hidden"
            onKeyDown={(event) => {
                switch (event.key) {
                    case "ArrowLeft": change(clampWidth(width - 12)); break
                    case "ArrowRight": change(clampWidth(width + 12)); break
                    case "Enter": fit(event.currentTarget); break
                    case "Home": change(minWidth); break
                    case "End": change(maxWidth); break
                    case "Escape": cancel(); break
                    default: return
                }
                event.preventDefault()
            }}
            onPointerDown={(event) => {
                if (event.button !== 0 || !event.isPrimary) return
                start.current = event.clientX
                event.currentTarget.setPointerCapture(event.pointerId)
            }}
            onPointerMove={(event) => {
                if (start.current === null || !guide.current || !event.isPrimary) return
                const next = clampWidth(width + event.clientX - start.current)
                guide.current.style.transform = "translateX(" + (next - width) + "px)"
            }}
            onPointerUp={(event) => {
                if (start.current === null || !event.isPrimary) return
                const diff = event.clientX - start.current
                cancel()
                if (Math.abs(diff) >= 2) change(clampWidth(width + diff))
            }}
            onLostPointerCapture={cancel}
            onDoubleClick={(event) => fit(event.currentTarget)}
        >
            <span ref={guide} className="h-4 w-px bg-border group-hover/resize:bg-primary group-focus-visible/resize:w-1 group-focus-visible/resize:bg-primary group-active/resize:h-full" />
        </span>
    )
}
