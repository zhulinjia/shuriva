import { useState } from "react"
import { Button } from "@/components/ui/button"
import { ZoomControls, type Zoom } from "./zoom-controls"
import type { ChartTime } from "@shared/schemas/workspace-blocks/chart"
import { chartLinkParamsSchema } from "@shared/schemas/workspace-query"
import { drillWindow, finer, units } from "./calendar"
import type { ChartProps } from "./chart-block"
import type { AnalysisPlot } from "./analysis"
import type { Slot } from "./series"

export function useExploration(props: ChartProps, full: AnalysisPlot) {
    const { component, window, time, changeTime, linked, onLink, result } = props
    const [history, setHistory] = useState<ChartTime[]>([])
    const [zoom, setZoom] = useState<Zoom>()
    const [picked, pick] = useState<{ key?: string; label: string; stamp?: number }>()
    const [notice, setNotice] = useState("")
    const defaults = JSON.stringify(component.time)
    const [original, setOriginal] = useState(defaults)
    if (original !== defaults) {
        setOriginal(defaults)
        setHistory([])
        setZoom(undefined)
        pick(undefined)
        setNotice("")
    }
    const slots = full.slots
    const bounds = zoom && zoom.end < slots.length ? zoom : { start: 0, end: slots.length - 1 }
    const plot = bounds === zoom ? { ...full, slots: slots.slice(bounds.start, bounds.end+1) } : full
    const canDrill = window && changeTime && finer[window.unit] && !component.transforms?.length
    const active = picked?.stamp === result.updatedAt ? picked : undefined
    const drill = canDrill && active?.key ? drillWindow(window, active.key) : undefined
    function clear() {
        if (linked !== undefined) onLink?.()
        pick(undefined)
        setNotice("")
    }
    function change(next: ChartTime, trail: ChartTime[] = []) {
        clear()
        setZoom(undefined)
        setHistory(trail)
        changeTime?.(next)
    }
    function choose(slot?: Slot) {
        if (!slot || result.pending) return
        setNotice("")
        if (canDrill) pick({ key: slot.key, label: slot.label, stamp: result.updatedAt })
        if (!onLink) return
        const index = slot.indices[0]
        const value = index !== undefined ? result.rows[index]?.[component.xField] : undefined
        const params = chartLinkParamsSchema.safeParse({ componentId: component.id, value, chart: window })
        if (!params.success) {
            onLink()
            setNotice("该数据点没有可用于联动的分组值。")
        } else onLink(params.data, slot.label)
    }
    const interactive = !!(canDrill || onLink) && !props.readOnly
    const controls = !!slots.length && <ZoomControls slots={slots} zoom={bounds} set={setZoom}
        select={interactive ? (i) => choose(slots[i]) : undefined} />
    const bar = (!!drill || history.length > 0 || linked !== undefined || notice || bounds === zoom) &&
        <div className="flex flex-wrap items-center gap-2 px-4 pt-2 text-caption">
            {notice && <span role="status">{notice}</span>}
            {bounds === zoom && <Button variant="outline" size="xs" onClick={() => setZoom(undefined)}>重置区间</Button>}
            {history.length > 0 && <Button variant="outline" size="xs"
                onClick={() => change(history.at(-1)!, history.slice(0,-1))}>返回上一级</Button>}
            <span className="wrap-anywhere">{linked ?? active?.label}</span>
            {linked !== undefined && <Button size="xs" variant="outline" onClick={clear}>清除联动</Button>}
            {drill?.unit && time && <Button size="xs" variant="outline"
                onClick={() => change({ ...drill, fill: time.fill }, [...history, time])}>下钻到{units[drill.unit]}</Button>}
        </div>
    return { plot, change, controls, bar, select: interactive ? (i: number) => choose(plot.slots[i % plot.slots.length]) : undefined }
}
