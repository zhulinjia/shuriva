import { useEffect, useRef, useState } from "react"
import type { CSSProperties, PointerEvent, ReactNode } from "react"
import { useMediaQuery } from "@/hooks/use-media-query"

const WIDTH_KEY = "shuriva-ai-sidebar-width"
const MIN_WIDTH = 300
const MAX_WIDTH = 560
const DIVIDER_WIDTH = 7

function initialWidth() {
  try {
    const saved = Number(globalThis.localStorage?.getItem(WIDTH_KEY))
    if (saved >= MIN_WIDTH && saved <= MAX_WIDTH) return saved
  } catch { /* The panel remains usable without browser storage. */ }
  return 400
}

function useSplitContainer(minCanvasWidth: number) {
  const [containerWidth, setContainerWidth] = useState(1200)
  const [availableHeight, setAvailableHeight] = useState<number | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const element = containerRef.current
    if (!element) return
    const updateHeight = () => setAvailableHeight(Math.max(280, window.innerHeight - Math.max(0, element.getBoundingClientRect().top)))
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setContainerWidth(entry.contentRect.width)
      updateHeight()
    })
    observer.observe(element)
    window.addEventListener("resize", updateHeight)
    updateHeight()
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", updateHeight)
    }
  }, [])

  const panelSpace = containerWidth - minCanvasWidth - DIVIDER_WIDTH
  const stacked = useMediaQuery("(max-width: 880px)") || panelSpace < MIN_WIDTH
  const maxWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, panelSpace))
  return { containerRef, stacked, maxWidth, availableHeight }
}

function useDivider(maxWidth: number) {
  const [preferredWidth, setPreferredWidth] = useState(initialWidth)
  const dragRef = useRef<{ x: number; width: number } | null>(null)
  const frameRef = useRef(0)
  const latestWidthRef = useRef(preferredWidth)
  const width = Math.min(maxWidth, Math.max(MIN_WIDTH, preferredWidth))

  useEffect(() => () => cancelAnimationFrame(frameRef.current), [])

  const changeWidth = (value: number) => {
    const next = Math.min(maxWidth, Math.max(MIN_WIDTH, value))
    latestWidthRef.current = next
    cancelAnimationFrame(frameRef.current)
    frameRef.current = requestAnimationFrame(() => setPreferredWidth(next))
  }
  const rememberWidth = () => {
    try { globalThis.localStorage?.setItem(WIDTH_KEY, String(latestWidthRef.current)) } catch { /* preference only */ }
  }
  const start = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = { x: event.clientX, width }
  }
  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) changeWidth(dragRef.current.width - (event.clientX - dragRef.current.x))
  }
  const stop = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return
    dragRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    rememberWidth()
  }

  return { width, start, move, stop, changeWidth, rememberWidth }
}

/** Shared full-height workspace and AI panel; width is a device preference. */
export function WorkspaceSplitView({
  children,
  sidebar,
  sidebarCollapsed = false,
  minCanvasWidth = 360,
}: {
  children: ReactNode
  sidebar: ReactNode
  sidebarCollapsed?: boolean
  minCanvasWidth?: number
}) {
  const { containerRef, stacked, maxWidth, availableHeight } = useSplitContainer(minCanvasWidth)
  const { width, start, move, stop, changeWidth, rememberWidth } = useDivider(maxWidth)

  return (
    <div ref={containerRef} className="workspace-split" data-stacked={stacked} style={{
      "--ai-divider-width": `${DIVIDER_WIDTH}px`,
      ...(availableHeight ? { height: `${availableHeight}px` } : {}),
    } as CSSProperties}>
      <div className="workspace-split-canvas">
        {children}
      </div>
      <div role="separator" hidden={sidebarCollapsed || stacked} aria-label="调整 AI 侧栏宽度" aria-orientation="vertical" aria-valuemin={MIN_WIDTH} aria-valuemax={maxWidth} aria-valuenow={width} tabIndex={0}
        className="workspace-split-separator" onPointerDown={start} onPointerMove={move} onPointerUp={stop} onPointerCancel={stop}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
          event.preventDefault()
          changeWidth(width + (event.key === "ArrowLeft" ? 16 : -16))
          rememberWidth()
        }}><span /></div>
      <aside id="workspace-ai-panel" hidden={sidebarCollapsed} aria-label="AI 工作台助手" className="workspace-split-sidebar"
        style={{ "--ai-panel-width": `${width}px` } as CSSProperties}>{sidebar}</aside>
    </div>
  )
}
