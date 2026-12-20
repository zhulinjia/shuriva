import { useEffect, useRef } from "react"
import { Area, Bar, CartesianGrid, ComposedChart, Line, type DotItemDotProps, type LabelProps, ReferenceLine, usePlotArea, useXAxisTicks, useYAxisTicks, useYAxisScale, XAxis, YAxis } from "recharts"
import { ChartContainer, ChartTooltip } from "@/components/ui/chart"
import { formattedValue } from "../shared/scalar"
import { displayField } from "../shared/query-description"
import { denseBarPath } from "./chart-projection"
import type { AnalysisLine } from "./analysis"
import type { Chart, Metric, Slot } from "./series"

const axisNumber = new Intl.NumberFormat("zh-CN", { notation: "compact", maximumSignificantDigits: 4 })
const shortLabel = (label: string) => label.length > 12 ? `${label.slice(0, 11)}…` : label

// Keep dense bars in a single path during sidebar and grid resizing.
function DenseBars({ slots, metric }: { slots: Slot[]; metric: Metric }) {
    const area = usePlotArea()
    const scale = useYAxisScale()
    if (!area || !scale) return null
    const points = slots.map((slot) => ({ value: slot.values[metric.index] }))
    return <path data-series="bars" d={denseBarPath(points, area, scale)} fill={metric.color} />
}

// Tooltip state is throttled. Resolve the actual click against the current axes,
// including the first tap on a touch screen, without intercepting hover events.
function ClickSeries({ horizontal, bands, count, choose }: {
    horizontal: boolean; bands: boolean; count: number; choose: (i: number) => void
}) {
    const anchor = useRef<SVGGElement>(null)
    const area = usePlotArea()
    const x = useXAxisTicks()
    const y = useYAxisTicks()
    const ticks = horizontal ? y : x
    useEffect(() => {
        const svg = anchor.current?.ownerSVGElement
        if (!svg || !area || !count) return
        const click = (event: MouseEvent) => {
            // Calendar gaps can be narrower than the marker or even one device pixel.
            // A click on a rendered dot belongs to that slot, including the outer half of end dots.
            const marker = event.target instanceof SVGElement ? event.target.getAttribute("data-point-index") : null
            if (marker !== null && Number.isInteger(+marker) && +marker >= 0 && +marker < count) {
                choose(+marker)
                return
            }
            const matrix = svg.getScreenCTM()
            if (!matrix) return
            const p = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse())
            if (p.x < area.x || p.y < area.y || p.x > area.x + area.width || p.y > area.y + area.height) return
            const value = horizontal ? p.y : p.x
            const ratio = horizontal ? (p.y - area.y) / area.height : (p.x - area.x) / area.width
            let index = bands ? Math.min(count - 1, Math.floor(ratio * count)) : Math.round(ratio * (count - 1))
            if (ticks?.length === count) {
                for (let i = 0; i < count; i++) {
                    if (Math.abs(ticks[i]!.coordinate - value) < Math.abs(ticks[index]!.coordinate - value)) index = i
                }
            }
            choose(index)
        }
        svg.addEventListener("click", click)
        return () => svg.removeEventListener("click", click)
    }, [area, ticks, horizontal, bands, count, choose])
    return <g ref={anchor} />
}

function ValueTag({ viewBox, index = 0, slots, metric, horizontal, widthHint }: Pick<LabelProps, "viewBox" | "index"> & {
    slots: Slot[]; metric: Metric; horizontal: boolean; widthHint: number
}) {
    const area = usePlotArea()
    const slot = slots[index]
    if (!area || !viewBox || !("x" in viewBox) || !slot || slot.values[metric.index] == null) return null
    const { x, y, height = 0, width = 0 } = viewBox
    if (x == null || y == null) return null
    const stride = Math.ceil(slots.length * (horizontal ? 20 / area.height : widthHint / area.width))
    if (index % Math.max(1, stride) !== 0 || widthHint > area.width) return null
    const left = horizontal ? x + width + 6 : x + width / 2
    const pos = Math.max(area.x + widthHint / 2, Math.min(left, area.x + area.width - widthHint / 2))
    const top = horizontal ? y + height / 2 + 4 : y - 6
    return <text x={horizontal ? x + width + 6 : pos} y={top} className="recharts-label fill-foreground text-caption tabular-nums"
        textAnchor={horizontal ? "start" : "middle"}>{formattedValue(slot.values[metric.index], metric.format)}</text>
}

// Dense curves only need persistent markers for observations with no adjacent segment.
function persistentDots(slots: Slot[], metric: Metric) {
    const visible = (i: number) => slots[i]?.values[metric.index] != null && (slots.length <= 80 ||
        slots[i - 1]?.values[metric.index] == null && slots[i + 1]?.values[metric.index] == null)
    if (!slots.some((_, i) => visible(i))) return false
    return ({ index, cx, cy }: DotItemDotProps) => visible(index) && cx != null && cy != null
        ? <circle key={index} data-point-index={index} className="recharts-line-dot" cx={cx} cy={cy} r={3} fill={metric.color} />
        : null
}

function PointInfo({ component, slot, metrics }: { component: Chart; slot: Slot; metrics: Metric[] }) {
    return <div role="status" className="max-w-56 rounded-md border bg-popover px-3 py-2 text-caption shadow-raised wrap-anywhere">
        <p className="text-muted-foreground">{component.fieldLabels && displayField(component.xField, component.fieldLabels) + " · "}{slot.label}</p>
        {metrics.map(({ index, name, color }) =>
            <p key={index} className="font-medium tabular-nums">
                {metrics.length > 1 && <span className="mr-1.5 inline-block size-2 rounded-full" style={{background: color}} />}
                {name} · {slot.originals[index]}{index === 0 && slot.values[index] != null && component.appearance?.unit}
            </p>)}
        {slot.notes?.map((text) => <p key={text} className="tabular-nums">{text}</p>)}
    </div>
}

export type PlotProps = { selectPoint?: (index: number) => void; partial?: boolean; component: Chart; slots: Slot[]; metrics: Metric[] }

export function SeriesPlot({ component, slots, metrics, lines, selectPoint }: PlotProps & { lines?: AnalysisLine[] }) {
    const style = component.appearance
    const type = component.chartType
    const horizontal = type === "horizontalBar"
    const stacked = type === "stackedBar" || type === "stackedArea"
    const dense = slots.length > 80
    const bands = horizontal || type === "bar" || type === "stackedBar" || type === "combo" || metrics.some(m => m.mark === "bar")
    const first = metrics[0]!
    const denseBars = dense && metrics.length === 1 && (first.mark ?? component.chartType) === "bar" && first.axis !== "right"
    const widthHint = style?.labels && !dense
        ? Math.max(...slots.map((s) => formattedValue(s.values[first.index], first.format).length)) * 8 + 10 : 0
    const axes = [...new Set(metrics.map((m) => m.axis ?? "left"))]
    const start = slots[0]?.key
    const sameDay = start?.slice(0, 10) === slots.at(-1)?.key?.slice(0, 10)
    const categoryLabel = start && start.length > 10 ? (label: string) => label.slice(sameDay ? 11 : 5) : shortLabel
    return (
        <ChartContainer config={{}} className="aspect-auto h-[var(--plot-height,15rem)] w-full min-w-0 focus-within:ring-2 focus-within:ring-ring max-[880px]:h-[var(--plot-height,12rem)] [&_.recharts-active-dot]:pointer-events-none">
            <ComposedChart className={selectPoint ? "cursor-pointer" : undefined} layout={horizontal ? "vertical" : "horizontal"} stackOffset={stacked ? "sign" : "none"} data={slots} accessibilityLayer title={component.title} margin={{ top: style?.labels ? 20 : 8, right: horizontal && style?.labels ? Math.min(widthHint, 100) : 12, left: 0, bottom: 0 }}>
                {style?.grid !== false && <CartesianGrid horizontal={!horizontal} vertical={horizontal} />}
                {horizontal ? <YAxis type="category" dataKey="label" tickFormatter={categoryLabel} width={90} axisLine={false} tickLine={false} /> :
                    <XAxis dataKey="label" scale={denseBars ? "band" : "auto"} interval="preserveStartEnd" tickFormatter={categoryLabel}
                        minTickGap={16} tickMargin={8} axisLine={false} tickLine={false} />}
                {axes.map((axis) => {
                    const format = metrics.find((m) => (m.axis ?? "left") === axis)?.format
                    const tickFormatter = format ? (tick: number) => formattedValue(tick, format) : axisNumber.format
                    return horizontal ? <XAxis key={axis} type="number" xAxisId={axis === "right" ? 1 : 0}
                        orientation={axis === "right" ? "top" : "bottom"} tickFormatter={tickFormatter} axisLine={false} tickLine={false} /> :
                        <YAxis key={axis} yAxisId={axis === "right" ? 1 : 0} orientation={axis} includeHidden={denseBars}
                            tickFormatter={tickFormatter} width={format && axes.length === 1 ? 100 : 60} axisLine={false} tickLine={false} />
                })}
                {axes.includes("left") && lines?.map(({ value, kind, name }) =>
                    <ReferenceLine key={kind} ifOverflow="extendDomain" x={horizontal ? value : undefined}
                        y={horizontal ? undefined : value} stroke={kind === "warning" ? "var(--destructive)" : "var(--muted-foreground)"}
                        strokeDasharray="4 4" label={{value: name, position: "insideTopRight", fill: "var(--muted-foreground)"}} />
                )}
                <ChartTooltip includeHidden={denseBars} isAnimationActive={false} content={({ active, activeIndex }) => {
                    const slot = active && slots[Number(activeIndex)]
                    return slot ? <PointInfo component={component} slot={slot} metrics={metrics} /> : null
                }} />
                {metrics.map((m) => {
                    const mark = m.mark ?? (type === "combo" ? m.index === 0 ? "bar" : "line" : type)
                    const props = { dataKey: `values[${m.index}]`, yAxisId: !horizontal && m.axis === "right" ? 1 : 0,
                        xAxisId: horizontal && m.axis === "right" ? 1 : 0, stackId: stacked ? "total" : undefined, isAnimationActive: false }
                    const label = !!style?.labels && m === first && slots.length <= 50 && {
                        content: <ValueTag slots={slots} metric={m} horizontal={horizontal} widthHint={widthHint} />,
                    }
                    const curve = style?.smooth ? "monotone" : "linear"
                    if (mark === "area" || mark === "stackedArea") return <Area label={label} type={curve} key={m.index} {...props} fill={m.color} fillOpacity={stacked ? 0.65 : 0.18} stroke={m.color} dot={persistentDots(slots, m)} />
                    if (mark === "line") return <Line label={label} type={curve} key={m.index} {...props} stroke={m.color} strokeWidth={2} dot={persistentDots(slots, m)} />
                    return <Bar label={label} key={m.index} {...props} hide={denseBars} fill={m.color} maxBarSize={56} radius={stacked ? 0 : horizontal ? [0, 3, 3, 0] : [3, 3, 0, 0]} />
                })}
                {selectPoint && <ClickSeries horizontal={horizontal} bands={bands} count={slots.length} choose={selectPoint} />}
                {denseBars && <DenseBars slots={slots} metric={first} />}
            </ComposedChart>
        </ChartContainer>
    )
}
