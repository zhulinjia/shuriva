import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react"
import { pointBudget } from "@shared/time-grain"
import { Ellipsis } from "lucide-react"
import { chartSupportsTransforms } from "@shared/schemas/browser-transform"
import { chartTypeIssue, chartTypeNames, type ChartType } from "@shared/schemas/workspace-blocks/chart"
import { NativeSelect } from "@/components/ui/native-select"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { BlockViewport } from "../shared/block-viewport"
import { WorkspaceComponentTitle, WorkspaceQueryActions, WorkspaceQueryContent, WorkspaceQueryDescription } from "../shared/query-content"
import { TimeControls } from "./time-controls"
import { useExploration } from "./exploration"
import { projectSeries } from "./series"
import { analyze } from "./analysis"
import { comparePeriod } from "./comparison"
import { units } from "./calendar"
import { formatTimeInterval } from "@shared/calendar-days"
import type { ChartProps } from "./chart-block"
import WorkspaceChart from "./chart-view"

const Settings = lazy(() => import("./chart-settings"))

function ChartTools({ props, type, select, controls }: { controls: ReactNode; props: ChartProps; type: ChartType; select: (next?: ChartType) => void }) {
    const [open, setOpen] = useState(false)
    const [editing, setEditing] = useState(false)
    const { component, commitChart } = props
    return <>
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger render={<Button type="button" variant="ghost" size="icon-sm" aria-label="更多图表操作" title="更多图表操作" />}>
                <Ellipsis />
            </PopoverTrigger>
            <PopoverContent align="end" className="max-h-[min(var(--available-height,100dvh),calc(100dvh-1rem))] w-60 gap-3 overflow-y-auto overscroll-contain [&>*]:shrink-0">
                <PopoverTitle className="sr-only">当前图表</PopoverTitle>
                {commitChart && <Button variant="outline" size="sm" onClick={() => { setOpen(false); setEditing(true) }}>图表设置</Button>}
                <label className="grid gap-1 text-caption">切换图形
                    <NativeSelect aria-label="切换图形" value={type} onChange={(e) => select(e.target.value as ChartType)}>
                        {(Object.keys(chartTypeNames) as ChartType[]).map((chartType) => {
                            const invalid = chartTypeIssue({ ...component, chartType }) ||
                                (chartType === "scatter" && component.chartType !== "scatter" && "散点图需要先验证横轴字段")
                            return <option key={chartType} value={chartType} disabled={!!invalid} title={invalid || undefined}>{chartTypeNames[chartType]}</option>
                        })}
                    </NativeSelect>
                </label>
                {controls}
                <p className="text-caption text-muted-foreground">以上调整仅本次打开有效。</p>
            </PopoverContent>
        </Popover>
        {editing && <Suspense fallback={<span role="status">加载设置…</span>}>
            <Settings {...props} close={() => setEditing(false)}
                commitChart={commitChart && ((chart) => { select(); commitChart(chart) })} />
        </Suspense>}
    </>
}

// Measure the in-place panel, including when full-screen. Report the initial
// budget right away and only publish a settled change when dragging a divider.
function useChartWidth(report: ChartProps["onBudget"]) {
    const header = useRef<HTMLDivElement>(null)
    useEffect(() => {
        if (!report || !header.current) return
        let current: number | undefined
        let timer: ReturnType<typeof setTimeout> | undefined
        const observer = new ResizeObserver(([entry]) => {
            if (!entry || !entry.contentRect.width) return
            const next = pointBudget(entry.contentRect.width)
            clearTimeout(timer)
            if (next === current) return
            const publish = () => {
                current = next
                report(next)
            }
            if (current === undefined) publish()
            else timer = setTimeout(publish, 200)
        })
        observer.observe(header.current)
        return () => {
            clearTimeout(timer)
            observer.disconnect()
        }
    }, [report])
    return header
}

export default function ChartPanel(props: ChartProps) {
    const { component, query, source, result, window, time, today, changeTime } = props
    const [temporary, select] = useState<ChartType>()
    const header = useChartWidth(props.onBudget)
    const [originalType, setOriginalType] = useState(component.chartType)
    if (component.chartType !== originalType) {
        setOriginalType(component.chartType)
        select(undefined)
    }
    const view = temporary && !chartTypeIssue({ ...component, chartType: temporary }) ? { ...component, chartType: temporary } : component
    const partial = result.hasMore || query.offset > 0
    const series = projectSeries(view, result.rows, result.transforms, time, window, partial)
    const full = comparePeriod(analyze(series, view, partial), view, props.comparison, partial)
    const explore = useExploration(props, full)
    return (
        <BlockViewport title={component.title} kind="图表">
            {(fullscreen, expanded) => <>
                <div ref={header} className="@container/chart-header flex flex-wrap items-center gap-x-2 border-b px-4 py-2 max-[880px]:px-3">
                    <WorkspaceComponentTitle title={component.title} source={source} />
                    {time && changeTime && (
                        <div className="min-w-0 @max-[40rem]/chart-header:order-last @max-[40rem]/chart-header:mt-2 @max-[40rem]/chart-header:basis-full">
                            <TimeControls time={time} change={explore.change} fixed={!!component.transforms?.length}
                                resolved={result.status === "ready" ? window?.unit : undefined} />
                        </div>
                    )}
                    <WorkspaceQueryActions id={component.id} title={component.title} result={result} paused={props.comparison?.unavailable}
                        leading={!props.onPoint && chartSupportsTransforms(component, query) && (
                            !window || window.unit === "day" && !time?.clip && (!time?.range || time.unit === "day") ? result.transformControl
                                : props.pendingScript && time && changeTime && <Button type="button" size="sm" variant="outline"
                                    onClick={() => explore.change({ range: time.range, fill: time.fill, unit: "day" })}>切回按日查看脚本</Button>
                        )}>
                        {fullscreen}
                        {!props.readOnly && <ChartTools controls={explore.controls} props={props} type={view.chartType} select={select} />}
                    </WorkspaceQueryActions>
                    <WorkspaceQueryDescription query={query} fieldLabels={component.fieldLabels} unit={window && units[window.unit]} />
                </div>
                {result.queryControls}
                {window?.from && <p className="px-4 pt-2 text-caption text-muted-foreground">
                    {window.interval ? formatTimeInterval(window.interval) :
                        window.to && window.from > window.to ? "该周期内没有对应日期" : window.from + " 至 " + window.to} · {window.interval?.wallOnly ? "数据源本地时间" : window.interval?.timezone ?? "按服务端日历分组"}
                </p>}
                {explore.bar}
                {result.status === "ready" && props.comparison?.retry && (
                    <Button type="button" size="sm" variant="outline" className="mx-4 mt-2"
                        disabled={result.pending} onClick={props.comparison.retry}>重试对比时段</Button>
                )}
                <WorkspaceQueryContent result={result}>
                    {(rows) => <WorkspaceChart component={view} count={rows.length} plot={explore.plot} select={explore.select}
                        expanded={expanded} time={time} window={window} today={today} partial={partial} />}
                </WorkspaceQueryContent>
            </>}
        </BlockViewport>
    )
}
