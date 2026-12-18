import { createContext, useContext, Fragment, useState, type ReactNode } from "react"
import { displayField } from "../shared/query-description"
import { formattedValue } from "../shared/scalar"
import { colorAt, type Chart, type Metric, type Slot } from "./series"
import type { PlotProps } from "./series-plot"
import { extent, navigatePoint, portions, sector } from "./special-geometry"

const PointAction = createContext<PlotProps["selectPoint"]>(undefined)

type Single = { component: Chart; slots: Slot[]; metric: Metric }
const percentage = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 })
const compact = new Intl.NumberFormat("zh-CN", { notation: "compact", maximumSignificantDigits: 4 })

function Inspection({ component, count, columns = 1, describe, children }: {
    component: Chart; count: number; columns?: number; describe: (index: number) => string; children: (index: number) => ReactNode
}) {
    const [selected, select] = useState(0)
    const active = Math.min(selected, count - 1)
    const choose = useContext(PointAction)
    return <div role="group" tabIndex={0} aria-label={component.title + "，使用方向键查看数据点"}
        data-special-plot={component.chartType}
        className={"min-w-0 space-y-2 rounded-sm focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring " +
            (choose ? "[&_[data-plot-point]]:cursor-pointer [&_[data-plot-slice]]:cursor-pointer" : "")}
        onClick={(event) => {
            const target = event.target instanceof Element && event.target.closest("[data-plot-point],[data-plot-slice]")
            if (target) choose?.(Number(target.getAttribute("data-plot-point") ?? target.getAttribute("data-plot-slice")))
        }}
        onKeyDown={(event) => {
            if (choose && event.key === "Enter") choose(active)
            const next = navigatePoint(event.key, active, count, columns)
            if (next === undefined) return
            event.preventDefault()
            select(next)
            event.currentTarget.querySelector(`[data-plot-point="${next}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" })
        }}
        onPointerOver={(event) => {
            const target = event.target instanceof Element && event.target.closest("[data-plot-point],[data-plot-slice]")
            if (target) select(Number(target.getAttribute("data-plot-point") ?? target.getAttribute("data-plot-slice")))
        }}>
        {children(active)}
        <p role="status" data-plot-tooltip="" className="text-label tabular-nums wrap-anywhere">
            {describe(active)}
        </p>
    </div>
}

function Hint({ children }: { children: ReactNode }) {
    return <p role="status" className="text-label text-muted-foreground">{children}</p>
}

function Circular({ component, slots, metric, partial }: Single & { partial: boolean }) {
    const result = portions(slots.map((slot) => slot.values[metric.index]), partial)
    if (!result.slices) return <Hint>{result.message}</Hint>
    const { slices } = result
    const donut = component.chartType === "donut"
    const share = (index: number) => {
        const fraction = slices[index]!.fraction
        if (fraction == null) return "—"
        return fraction > 0 && fraction < 0.0001 ? "<0.01%" : percentage.format(fraction)
    }
    return <>
        <Inspection component={component} count={slots.length}
            describe={(i) => `${slots[i]!.label} · ${metric.name} ${slots[i]!.originals[metric.index]} · 占比 ${share(i)}`}>
            {(active) => <div className="flex flex-wrap items-center justify-center gap-4">
                <div className="relative aspect-square w-full max-w-56 shrink-0 basis-44 grow">
                    <svg viewBox="0 0 100 100" aria-hidden="true" className="block size-full">
                        {slices.map(({ start, end }, i) => end > start &&
                            <path key={i} data-plot-slice={i} d={sector(start, end, donut)}
                                stroke="var(--card)" strokeWidth={0.6} fill={colorAt(i)} opacity={active === i ? 1 : 0.8} />)}
                    </svg>
                    {donut && <div aria-hidden="true" className="pointer-events-none absolute inset-1/4 grid content-center text-center">
                        <p className="truncate text-caption text-muted-foreground">{slots[active]!.label}</p>
                        <p className="text-card-title font-semibold tabular-nums">{share(active)}</p>
                    </div>}
                </div>
                <div className="max-h-60 min-w-0 max-w-md grow basis-40 overflow-y-auto text-label">
                    {slots.map((slot, i) => <div key={i} data-plot-point={i}
                        className={"flex items-center gap-2 rounded-sm px-2 py-1.5 " + (i === active ? "bg-muted" : "")}>
                        <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: colorAt(i) }} />
                        <span className="min-w-0 flex-1 truncate">{slot.label}</span>
                        <span className="tabular-nums">{share(i)}</span>
                    </div>)}
                </div>
            </div>}
        </Inspection>
        {!!result.missing && <Hint>{result.missing} 项缺失，仅按有值项目计算占比。</Hint>}
    </>
}

function Funnel({ component, slots, metric }: Single) {
    const values = slots.map((slot) => slot.values[metric.index])
    if (values.some((value) => value != null && value < 0)) return <Hint>漏斗图需要非负数值，请检查各阶段的指标。</Hint>
    const max = Math.max(0, ...values.map((n) => n ?? 0))
    if (!max) return <Hint>各阶段均无正值，无法绘制漏斗图。</Hint>
    const width = (i: number) => (values[i] ?? 0) / max * 50
    return <Inspection component={component} count={slots.length}
        describe={(i) => `${slots[i]!.label} · ${metric.name} ${slots[i]!.originals[metric.index]}`}>
        {(active) => <div className="max-h-80 overflow-y-auto text-label">
            {slots.map((slot, i) => {
                const half = width(i)
                const next = width(i + 1)
                return <div key={i} data-plot-point={i} className="grid grid-cols-[1fr_2fr_1fr] items-center gap-2">
                    <span className={"truncate text-right " + (i === active ? "font-semibold" : "")}>{slot.label}</span>
                    {values[i] == null ? <span className="h-10 pt-2 text-center text-muted-foreground">—</span> :
                        <svg className="h-10 w-full" viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true" fill="var(--chart-1)">
                            <rect x={50 - half} width={2 * half} height={29} opacity={i === active ? 1 : 0.74} />
                            {values[i + 1] != null && <path opacity={0.18}
                                d={`M${50 - half},29 h${2 * half} L${50 + next},40 H${50 - next}Z`} />}
                        </svg>}
                    <span className="truncate tabular-nums">{slot.originals[metric.index]}</span>
                </div>
            })}
        </div>}
    </Inspection>
}

function Scatter({ component, slots, metric }: Single) {
    const points = slots.flatMap((slot) => {
        const x = slot.x
        const y = slot.values[metric.index]
        return x != null && y != null && Number.isFinite(x) && Number.isFinite(y) ? [{ x, y, slot }] : []
    })
    if (!points.length) return <Hint>缺少有效的坐标，请检查横轴和纵轴数值。</Hint>
    const horizontal = extent(points.map((item) => item.x))
    const vertical = extent(points.map((item) => item.y))
    const axis = displayField(component.xField, component.fieldLabels)
    const tick = (value: number, format: Metric["format"]) => format ? formattedValue(value, format) : compact.format(value)
    return <>
        <Inspection component={component} count={points.length} describe={(i) => {
            const { slot } = points[i]!
            return `${axis} ${slot.label} · ${metric.name} ${slot.originals[metric.index]}`
        }}>
            {(active) => <div aria-hidden="true" className="px-8 pt-3 pb-7 pl-18 text-caption text-muted-foreground tabular-nums">
                <div className="relative h-48 border-b border-l">
                    {horizontal.ticks.map((value, i) => <div key={i} className="absolute inset-y-0 border-l border-dashed"
                        style={{ left: horizontal.position(value) * 100 + "%" }}>
                        <span className="absolute top-full mt-1 w-16 -translate-x-1/2 truncate text-center">{tick(value, component.xFormat)}</span>
                    </div>)}
                    {vertical.ticks.map((value, i) => <div key={i} className="absolute inset-x-0 border-t border-dashed"
                        style={{ bottom: vertical.position(value) * 100 + "%" }}>
                        <span className="absolute right-full mr-2 w-16 -translate-y-1/2 truncate text-right">{tick(value, metric.format)}</span>
                    </div>)}
                    <svg className="absolute inset-0 size-full overflow-visible" fill="var(--chart-1)">
                        {points.map(({ x, y }, i) => <circle key={i} data-plot-point={i}
                            cx={horizontal.position(x) * 100 + "%"} cy={(1 - vertical.position(y)) * 100 + "%"}
                            r={5} opacity={0.72} />)}
                        <circle cx={horizontal.position(points[active]!.x) * 100 + "%"}
                            cy={(1 - vertical.position(points[active]!.y)) * 100 + "%"}
                            r={8} fill="none" stroke="var(--chart-1)" strokeWidth={2} pointerEvents="none" />
                    </svg>
                </div>
            </div>}
        </Inspection>
        {points.length < slots.length && <Hint>已略过 {slots.length - points.length} 条坐标缺失或无效的记录。</Hint>}
    </>
}

function Heatmap({ component, slots, metrics }: PlotProps) {
    const scale = extent(metrics.flatMap((m) => slots.flatMap((slot) => {
        const value = slot.values[m.index]
        return value == null ? [] : [value]
    })))
    const format = metrics[0]!.format
    const columns = slots.length
    return <Inspection component={component} count={columns * metrics.length} columns={columns} describe={(i) => {
        const slot = slots[i % columns]!
        const metric = metrics[Math.floor(i / columns)]!
        return `${slot.label} · ${metric.name} · ${slot.originals[metric.index]}`
    }}>
        {(active) => <>
            <div className="max-h-80 overflow-auto rounded-sm text-caption">
                <div className="grid gap-1 text-center" style={{ gridTemplateColumns: `5rem repeat(${columns}, minmax(4rem, 1fr))` }}>
                    <span className="sticky top-0 left-0 z-20 bg-card" />
                    {slots.map(({ label }, i) => <span key={i} className="sticky top-0 z-10 truncate bg-card py-1 text-muted-foreground">
                        {label}
                    </span>)}
                    {metrics.map((metric, row) => <Fragment key={metric.index}>
                        <span className="sticky left-0 z-10 truncate bg-card py-2 pr-1 text-right">{metric.name}</span>
                        {slots.map((slot, i) => {
                            const index = row * columns + i
                            const value = slot.values[metric.index]
                            const intensity = value == null ? 0 : 0.12 + scale.position(value) * 0.88
                            return <span key={i} data-plot-point={index}
                                className={"relative isolate scroll-mt-8 scroll-ml-22 truncate rounded-sm px-1 py-2 tabular-nums " +
                                    (active === index ? "outline-2 -outline-offset-2 outline-chart-2 " : "") +
                                    (value == null ? "bg-muted text-muted-foreground" : intensity > 0.62 ? "text-white" : "")}>
                                <span className="absolute inset-0 -z-10 bg-chart-1" style={{ opacity: intensity }} />
                                {value == null ? "—" : slot.originals[metric.index]}
                            </span>
                        })}
                    </Fragment>)}
                </div>
            </div>
            <div className="flex flex-wrap items-center gap-1 text-caption text-muted-foreground wrap-anywhere">
                {formattedValue(scale.min, format)}
                {[0.12, 0.34, 0.56, 0.78, 1].map((opacity) =>
                    <span key={opacity} className="h-2 w-4 rounded-xs bg-chart-1" style={{ opacity }} />)}
                {formattedValue(scale.max, format)}
            </div>
        </>}
    </Inspection>
}

export default function SpecialPlot(props: PlotProps) {
    return <PointAction value={props.selectPoint}><PlotContent {...props} /></PointAction>
}

function PlotContent({ component, slots, metrics, partial = false }: PlotProps & { partial?: boolean }) {
    const metric = metrics[0]
    if (!metric || !slots.length || slots.every((slot) => metrics.every((m) => slot.values[m.index] == null))) {
        return <Hint>暂无可绘制的数值。</Hint>
    }
    if (component.chartType === "heatmap") return <Heatmap component={component} slots={slots} metrics={metrics} />
    if (component.chartType === "scatter") return <Scatter component={component} slots={slots} metric={metric} />
    if (component.chartType === "funnel") return <Funnel component={component} slots={slots} metric={metric} />
    return <Circular component={component} slots={slots} metric={metric} partial={partial} />
}
