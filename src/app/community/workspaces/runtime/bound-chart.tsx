import { useContext, useEffect, useState } from "react"
import type { ChartTime } from "@shared/schemas/workspace-blocks/chart"
import type { ChartProps } from "@/components/workspace-blocks/chart/chart-block"
import type { WorkspaceQuery, WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { BlockConfig } from "@/components/workspace-blocks/shared/types"
import { comparisonWindow } from "@/components/workspace-blocks/chart/comparison"
import { projectSeries } from "@/components/workspace-blocks/chart/series"
import { blockRegistry } from "@/components/workspace-blocks/registry"
import { interval, localDay } from "@/components/workspace-blocks/chart/calendar"
import { TransformHost } from "./transforms/host"
import { useWorkspaceComponent, type QueryContext } from "./use-workspace-component"

export default function BoundChart({ component, query, source, context, commitChart, link, onPoint }: {
    link?: WorkspaceRuntimeParams["link"]; onPoint?: ChartProps["onPoint"]
    component: BlockConfig<"chart">; query: WorkspaceQuery; source?: string; context: QueryContext; commitChart?: (chart: BlockConfig<"chart">) => void
}) {
    const pendingScript = useContext(TransformHost)?.candidate?.componentId === component.id
    const timed = query.timeBucket?.as === component.xField
    const defaults = JSON.stringify(component.time)
    const [original, setOriginal] = useState(defaults)
    const [time, changeTime] = useState<ChartTime>(component.time ?? { range: "all" })
    if (original !== defaults) {
        setOriginal(defaults)
        changeTime(component.time ?? { range: "all" })
    }
    const [today, setToday] = useState(() => localDay(new Date()))
    useEffect(() => {
        if (!timed) return
        const update = () => setToday(localDay(new Date()))
        const timer = window.setInterval(update, 60_000)
        document.addEventListener("visibilitychange", update)
        return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", update) }
    }, [timed])
    const calendar = timed ? interval(time, today) : undefined
    const params = { chart: calendar, link }
    const result = useWorkspaceComponent(context, component.id, params, { pageInfo: true })
    const compare = component.analysis?.comparison
    const plan = context.scope.kind === "version" ? undefined : comparisonWindow(calendar, compare)
    const prior = useWorkspaceComponent(context, component.id, plan ? { chart: plan.other, link } : {}, { enabled: !!plan, pageInfo: true })
    const unavailable = !!plan && (prior.status === "error" || prior.status === "paused")
    const message = !plan ? context.scope.kind === "version" ? "历史预览不执行同期对比。" : undefined
        : unavailable ? "对比时段暂时无法查询。"
        : result.pending || prior.pending || result.status !== "ready" || prior.status !== "ready" ? "正在查询对比时段…"
        : prior.hasMore || query.offset > 0 ? "对比时段数据不完整，已暂停对比。" : undefined
    const comparison = !compare ? undefined : {
        unavailable, retry: plan && prior.failure?.retryable ? prior.refresh : undefined,
        plan, message, plot: plan && !message ? projectSeries(component, prior.rows, undefined, time, plan.other) : undefined,
    }
    const combined = !plan ? result : {
        ...result,
        inspection: result.inspection && {
            ...result.inspection,
            secondary: { label: "对比时段", read: prior.inspection?.read },
        },
        pending: result.pending || prior.pending, refreshing: result.refreshing || prior.refreshing,
        refresh: (trigger?: "automatic") => { result.refresh(trigger); prior.refresh(trigger) },
    }
    return <blockRegistry.chart pendingScript={pendingScript} document={context.document}
        onPoint={onPoint} comparison={comparison} commitChart={commitChart} readOnly={context.scope.kind === "version"} component={component} query={query} source={source} result={combined}
        time={timed ? time : undefined} window={calendar} today={today}
        changeTime={timed && context.scope.kind !== "version" ? changeTime : undefined} />
}
