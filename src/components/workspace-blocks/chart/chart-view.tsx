import { lazy, Suspense, useState, type CSSProperties } from "react"
import { explainTrend } from "./trend"
import { describeChart } from "../shared/query-description"
import { BlockIssue } from "../shared/block-status"
import type { ChartProps } from "./chart-block"
import { type Chart } from "./series"
import { type AnalysisPlot } from "./analysis"
import { SeriesPlot } from "./series-plot"

const SpecialPlot = lazy(() => import("./special-plot"))

const palettes = {
    ocean: ["#0369a1", "#0f766e", "#6366f1", "#0891b2", "#334155"],
    warm: ["#b45309", "#be123c", "#7c2d12", "#a21caf", "#e8790c"],
}
function plotStyle(component: Chart, expanded: boolean) {
    const palette = component.appearance?.palette
    const colors = palette && palette !== "default" ? palettes[palette] : []
    const height = component.appearance?.height
    return {
        ...Object.fromEntries(colors.map((c, i) => ["--chart-" + (i + 1), c])),
        "--plot-height": expanded ? "max(260px,calc(100dvh - 13rem))" : height ? height + "px" : undefined,
    } as CSSProperties
}

function Visual({ component, plot, partial, select }: { component: Chart; plot: AnalysisPlot; partial: boolean; select?: (index: number) => void }) {
    const [hidden, setHidden] = useState<number[]>([])
    const { slots, metrics } = plot
    const visible = metrics.filter((m) => !hidden.includes(m.index))
    const invalid = metrics.find((m) => slots.some((p) => p.values[m.index] === undefined))
    if (plot.message) return <p role="status" className="text-label text-muted-foreground">{plot.message}</p>
    if (invalid) return <p role="alert" className="text-label text-destructive wrap-anywhere">
        <BlockIssue status="failed" />「{invalid.name}」包含无法绘制的值，请改用数值字段。
    </p>
    return <>
        {metrics.length > 1 && component.appearance?.legend !== false && <div role="group" aria-label="图例" className="flex flex-wrap gap-x-3 gap-y-1">
            {metrics.map(({ name, index, color, axis }) => {
                const active = !hidden.includes(index)
                const last = active && visible.length === 1
                return <button type="button" key={index} aria-label={name} aria-pressed={active} disabled={last}
                    className="flex min-h-7 min-w-0 items-center gap-1.5 rounded-sm px-1 text-caption hover:bg-muted aria-[pressed=false]:text-muted-foreground aria-[pressed=false]:line-through"
                    onClick={() => setHidden(active ? [...hidden, index] : hidden.filter((i) => i !== index))}>
                    <span className="size-2 shrink-0 rounded-full" style={{background: active ? color : "var(--muted-foreground)"}} />
                    <span className="wrap-anywhere">{name}{axis === "right" && "（右轴）"}</span>
                </button>
            })}
        </div>}
        {slots.every((p) => visible.every((m) => p.values[m.index] == null)) ?
            <p role="status" className="text-label text-muted-foreground">纵轴数据均为空，暂无可绘制的数值。</p> :
            ["pie", "donut", "scatter", "heatmap", "funnel"].includes(component.chartType) ?
            <Suspense fallback={<p role="status">加载图形…</p>}>
                <SpecialPlot selectPoint={select} component={component} slots={slots} metrics={visible} partial={partial} />
            </Suspense> :
            <SeriesPlot selectPoint={select} lines={plot.lines} component={component} slots={slots} metrics={visible} />}
    </>
}

export default function WorkspaceChart({ component, time, window, today, partial, expanded, plot, select, count }: Pick<ChartProps, "time" | "window" | "today"> & {
    partial: boolean
    expanded: boolean
    component: Chart
    plot: AnalysisPlot
    count: number
    select?: (index: number) => void
}) {
    const trend = explainTrend(component, plot, window, partial)
    return (
        <figure style={plotStyle(component, expanded)} className="min-w-0 space-y-3 p-4 max-[880px]:p-3">
            <figcaption className="text-caption text-muted-foreground wrap-anywhere">{describeChart(component)}
                {component.appearance?.unit && " · 单位 " + component.appearance.unit}</figcaption>
            <Visual select={select} partial={partial} key={JSON.stringify([plot.metrics, component.appearance?.legend])} plot={plot} component={component} />
            {trend && <details className="text-caption tabular-nums wrap-anywhere" data-chart-trend="">
                <summary className="cursor-pointer font-medium">{trend.headline}</summary>
                <p className="mt-1 leading-5 text-muted-foreground">{trend.basis}</p>
            </details>}
            {plot.summary && <p data-analysis-summary="" className="text-label tabular-nums wrap-anywhere">{plot.summary}</p>}
            {plot.note && <p role="status" className="text-caption text-muted-foreground">{plot.note}</p>}
            {component.appearance?.labels && plot.slots.length > 50 &&
                <p className="text-caption text-muted-foreground">数据点较多，已省略常驻标签。悬停或使用方向键查看数值。</p>}
            {plot.warning && <p role="status" className="text-caption text-warning">{plot.warning}</p>}
            {plot.missing > 0 && <p className="text-caption text-muted-foreground">缺少 {plot.missing} 个时段，{partial ? "结果不完整，未返回时段保留为空" : time?.fill === "zero" ? "按设置补零" : "按空值显示"}。</p>}
            {window?.to && window.to === today && <p className="text-caption text-muted-foreground">包含今天，数据仍在更新。</p>}
            {partial && <p role="status" className="text-caption text-muted-foreground">仅显示查询返回的 {count} 条，范围不完整。请缩小区间或调整统计粒度。</p>}
        </figure>
    )
}
