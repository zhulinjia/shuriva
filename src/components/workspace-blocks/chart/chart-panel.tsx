import { lazy, Suspense, useEffect, useEffectEvent, useState, type ReactNode } from "react"
import { Ellipsis } from "lucide-react"
import { chartSupportsTransforms } from "@shared/schemas/browser-transform"
import { chartTypeIssue, chartTypeNames, type ChartType } from "@shared/schemas/workspace-blocks/chart"
import { NativeSelect } from "@/components/ui/native-select"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { BlockViewport } from "../shared/block-viewport"
import { WorkspaceComponentTitle, WorkspaceQueryContent, WorkspaceRefreshButton } from "../shared/query-content"
import { TimeControls } from "./time-controls"
import { useExploration } from "./exploration"
import { projectSeries } from "./series"
import { analyze } from "./analysis"
import { comparePeriod } from "./comparison"
import { units } from "./calendar"
import type { ChartProps } from "./chart-block"
import WorkspaceChart from "./chart-view"

const Settings = lazy(() => import("./chart-settings"))

function useRefresh(props: ChartProps, seconds: number, paused: boolean) {
    const refresh = useEffectEvent(() => {
        const { result } = props
        if (paused || result.status !== "ready" || result.pending || document.hidden || !navigator.onLine) return
        if (document.querySelector('[role="dialog"], [role="alertdialog"], [data-slot="popover-content"], [data-slot="dropdown-menu-content"]')) return
        result.refresh()
    })
    useEffect(() => {
        if (!seconds) return
        const id = window.setInterval(refresh, seconds * 1000)
        return () => window.clearInterval(id)
    }, [seconds])
}

function ChartTools({ props, type, select, controls }: { controls: ReactNode; props: ChartProps; type: ChartType; select: (next?: ChartType) => void }) {
    const [open, setOpen] = useState(false)
    const [editing, setEditing] = useState(false)
    const [seconds, setSeconds] = useState(0)
    const { component, commitChart } = props
    useRefresh(props, seconds, open || editing)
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
                <label className="grid gap-1 text-caption">刷新间隔
                    <NativeSelect aria-label="刷新间隔" value={seconds} onChange={(e) => setSeconds(Number(e.target.value))}>
                        <option value={0}>关闭</option><option value={30}>每 30 秒</option>
                        <option value={60}>每分钟</option><option value={300}>每 5 分钟</option>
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

export default function ChartPanel(props: ChartProps) {
    const { component, query, source, result, window, time, today, changeTime } = props
    const [temporary, select] = useState<ChartType>()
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
    const linked = props.document?.components.some((c) => c.type === "chart" && c.links?.includes(component.id))
    return (
        <BlockViewport title={component.title} kind="图表">
            {(fullscreen, expanded) => <>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b px-4 py-2.5 max-[880px]:px-3">
                    <div className="min-w-0 flex-[1_1_12rem]">
                        <WorkspaceComponentTitle title={component.title} fieldLabels={component.fieldLabels} source={source}
                            query={query} unit={window && units[window.unit]} />
                    </div>
                    {time && changeTime && <TimeControls time={time} change={explore.change} fixed={!!component.transforms?.length} />}
                    <div className="ml-auto flex items-center">
                        {!linked && chartSupportsTransforms(component) && (
                            !window || window.unit === "day" ? result.transformControl
                                : props.pendingScript && time && changeTime && <Button type="button" size="sm" variant="outline"
                                    onClick={() => explore.change({ ...time, unit: "day" })}>切回按日查看脚本</Button>
                        )}
                        <WorkspaceRefreshButton result={result} />
                        {fullscreen}
                        {!props.readOnly && <ChartTools controls={explore.controls} props={props} type={view.chartType} select={select} />}
                    </div>
                </div>
                {window?.from && <p className="px-4 pt-2 text-caption text-muted-foreground">{window.from} 至 {window.to} · 按数据源日历分组</p>}
                {explore.bar}
                <WorkspaceQueryContent result={result}>
                    {(rows) => <WorkspaceChart component={view} count={rows.length} plot={explore.plot} select={explore.select}
                        expanded={expanded} time={time} window={window} today={today} partial={partial} />}
                </WorkspaceQueryContent>
            </>}
        </BlockViewport>
    )
}
