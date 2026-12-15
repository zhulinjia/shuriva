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

export default function BoundChart({ component, query, source, context, commitChart, link, linked, onLink }: {
    link?: WorkspaceRuntimeParams["link"]; linked?: string; onLink?: ChartProps["onLink"]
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
    const message = !plan ? context.scope.kind === "version" ? "历史预览不执行同期对比。" : undefined
        : prior.status === "error" || prior.status === "paused" ? "对比时段暂时无法查询，请重新查询。"
        : prior.pending ? "正在查询对比时段…"
        : prior.hasMore || query.offset > 0 ? "对比时段数据不完整，已暂停对比。" : undefined
    const comparison = !compare ? undefined : {
        plan, message, plot: plan && !message ? projectSeries(component, prior.rows, undefined, time, plan.other) : undefined,
    }
    const combined = !plan ? result : {
        ...result, pending: result.pending || prior.refreshing, refreshing: result.refreshing || prior.refreshing,
        refresh: () => { result.refresh(); prior.refresh() },
    }
    return <blockRegistry.chart pendingScript={pendingScript} document={context.document.version === 2 ? context.document : undefined}
        linked={linked} onLink={onLink} comparison={comparison} commitChart={commitChart} readOnly={context.scope.kind === "version"} component={component} query={query} source={source} result={combined}
        time={timed ? time : undefined} window={calendar} today={today}
        changeTime={timed && context.scope.kind !== "version" ? changeTime : undefined} />
}
