import { useState } from "react"
import { Button } from "@/components/ui/button"
import { ZoomControls, type Zoom } from "./zoom-controls"
import { chartLinkParamsSchema } from "@shared/schemas/workspace-query"
import { displayedRequest, drillWindow, finer, pinTime, units, type ChartViewTime } from "./calendar"
import type { ChartProps } from "./chart-block"
import type { AnalysisPlot } from "./analysis"
import type { Slot } from "./series"

export function useExploration(props: ChartProps, full: AnalysisPlot) {
    const { component, window, time, changeTime, onPoint, result } = props
    const [history, setHistory] = useState<ChartViewTime[]>([])
    const [zoom, setZoom] = useState<Zoom>()
    const [picked, pick] = useState<{ key?: string; label: string; stamp?: number }>()
    const [notice, setNotice] = useState("")
    const [lastUnit, setLastUnit] = useState(window?.unit)
    if (result.status === "ready" && window?.unit !== lastUnit) {
        // Zoom indices and a picked label belong to the previous grid.
        setLastUnit(window?.unit)
        setZoom(undefined)
        pick(undefined)
    }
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
    const current = time && pinTime(time, window)
    const canDrill = window && changeTime && finer[window.unit]
    const active = picked?.stamp === result.updatedAt ? picked : undefined
    const drill = canDrill && active?.key ? drillWindow(window, active.key, current) : undefined
    function clear() {
        pick(undefined)
        setNotice("")
    }
    function change(next: ChartViewTime, trail: ChartViewTime[] = next.clip ? history : []) {
        clear()
        setZoom(undefined)
        setHistory(trail)
        changeTime?.(next)
    }
    function choose(slot?: Slot) {
        if (!slot || result.pending) return
        setNotice("")
        if (canDrill) pick({ key: slot.key, label: slot.label, stamp: result.updatedAt })
        if (!onPoint) return
        const index = slot.indices[0]
        const value = index !== undefined ? result.rows[index]?.[component.xField] : undefined
        const params = chartLinkParamsSchema.safeParse({ componentId: component.id, value, chart: current && displayedRequest(current, window) })
        if (!params.success) {
            setNotice("该数据点没有可查看的分组明细。")
        } else onPoint(params.data, slot.label)
    }
    const interactive = !!(canDrill || onPoint) && !props.readOnly
    const controls = !!slots.length && <ZoomControls slots={slots} zoom={bounds} set={setZoom} pending={result.pending}
        select={interactive ? (i) => choose(slots[i]) : undefined} />
    const bar = (!!drill || history.length > 0 || notice || bounds === zoom) &&
        <div className="flex flex-wrap items-center gap-2 px-4 pt-2 text-caption">
            {notice && <span role="status">{notice}</span>}
            {bounds === zoom && <Button variant="outline" size="xs" onClick={() => setZoom(undefined)}>重置区间</Button>}
            {history.length > 0 && <Button variant="outline" size="xs"
                onClick={() => change(history.at(-1)!, history.slice(0,-1))}>返回上一级</Button>}
            <span className="wrap-anywhere">{active?.label}</span>
            {drill?.unit && active && onPoint && interactive && <Button size="xs" variant="outline" disabled={result.pending}
                onClick={() => choose(slots.find(slot => slot.key === active.key))}>查看明细</Button>}
            {drill?.unit && current && interactive && <Button size="xs" variant="outline" disabled={result.pending}
                onClick={() => change({ ...drill, fill: current.fill }, [...history, current])}>下钻到{units[drill.unit]}</Button>}
        </div>
    return { plot, change, controls, bar, select: interactive && !result.pending ? (i: number) => choose(plot.slots[i % plot.slots.length]) : undefined }
}
