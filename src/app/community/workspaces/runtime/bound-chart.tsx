import { useContext, useState } from "react"
import type { ChartProps } from "@/components/workspace-blocks/chart/chart-block"
import type { WorkspaceQuery, WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { BlockConfig } from "@/components/workspace-blocks/shared/types"
import { comparisonRead } from "@/components/workspace-blocks/chart/comparison"
import { projectSeries } from "@/components/workspace-blocks/chart/series"
import { blockRegistry } from "@/components/workspace-blocks/registry"
import { chartRequest, defaultTime, interval, preciseWindow, type ChartViewTime } from "@/components/workspace-blocks/chart/calendar"
import { TransformHost } from "./transforms/host"
import { useWorkspaceComponent, type QueryContext } from "./use-workspace-component"

export default function BoundChart({ component, query, source, context, commitChart, link, onPoint }: {
    link?: WorkspaceRuntimeParams["link"]; onPoint?: ChartProps["onPoint"]
    component: BlockConfig<"chart">; query: WorkspaceQuery; source?: string; context: QueryContext; commitChart?: (chart: BlockConfig<"chart">) => void
}) {
    const pendingScript = useContext(TransformHost)?.candidate?.componentId === component.id
    const timed = query.timeBucket?.as === component.xField
    const defaults = JSON.stringify(component.time)
    const initial = defaultTime(component.time, query.timeBucket?.unit)
    const [original, setOriginal] = useState(defaults)
    const [selection, changeTime] = useState<ChartViewTime>(initial)
    const [targetPoints, setTargetPoints] = useState<number>()
    const [restoredOn, setRestoredOn] = useState<string>()
    if (original !== defaults) {
        setRestoredOn(undefined)
        setOriginal(defaults)
        changeTime(initial)
    }
    const scripted = !!component.transforms?.length
    const time: ChartViewTime = scripted ? { range: selection.range, fill: selection.fill, unit: "day" } : selection
    const automatic = timed && !!time.range && !time.unit
    const params = { chart: timed ? chartRequest(time, targetPoints) : undefined, link }
    const result = useWorkspaceComponent(context, component.id, params, { enabled: !automatic || !!targetPoints, pageInfo: true })
    const restored = time.anchor !== undefined && !time.clip
    function navigate(next: ChartViewTime) {
        setRestoredOn(next.anchor !== undefined && !next.clip ? result.today : undefined)
        changeTime(next)
    }
    // Returning to the original view reproduces the displayed interval.
    // The next refresh or midnight resumes the live rolling rule.
    if (original === defaults && restored && restoredOn && result.today && restoredOn !== result.today) {
        navigate({ ...time, anchor: undefined })
    }
    const calendar = timed ? interval(time, result.calendar, result.grain) : undefined
    const compare = component.analysis?.comparison
    const precise = preciseWindow(time)
    const history = context.scope.kind === "version"
    // Only a completed primary read knows its next anchor and automatic grain.
    const dependent = precise || automatic
    const waiting = dependent && (result.pending || result.status !== "ready")
    const comparisonQuery = !history && !waiting ? comparisonRead(time, calendar, compare) : undefined
    const prior = useWorkspaceComponent(context, component.id,
        comparisonQuery ? { chart: comparisonQuery.params, link } : {}, { enabled: !!comparisonQuery, pageInfo: true })
    const unavailable = !!comparisonQuery && (prior.status === "error" || prior.status === "paused")
    const message = history ? "历史预览不执行同期对比。"
        : waiting ? "正在查询对比时段…"
        : !comparisonQuery ? undefined
        : unavailable ? "对比时段暂时无法查询。"
        : result.pending || prior.pending || result.status !== "ready" || prior.status !== "ready" ? "正在查询对比时段…"
        : prior.hasMore || query.offset > 0 ? "对比时段数据不完整，已暂停对比。" : undefined
    const otherWindow = comparisonQuery && prior.calendar?.keys
        ? { ...comparisonQuery.window, keys: prior.calendar.keys } : comparisonQuery?.window
    const comparison = !compare ? undefined : {
        unavailable, retry: comparisonQuery && prior.failure?.retryable ? prior.refresh : undefined,
        plan: comparisonQuery?.plan, matches: comparisonQuery?.params.compare ? prior.calendar?.matches : undefined, message,
        plot: comparisonQuery && !message ? projectSeries(component, prior.rows, undefined, time, otherWindow) : undefined,
    }
    const primary = restored ? { ...result, refresh: () => navigate({ ...time, anchor: undefined }) } : result
    const combined = !comparisonQuery ? primary : {
        ...result,
        inspection: result.inspection && {
            ...result.inspection,
            secondary: { label: "对比时段", read: prior.inspection?.read },
        },
        pending: result.pending || prior.pending, refreshing: result.refreshing || prior.refreshing,
        refresh: (trigger?: "automatic") => { primary.refresh(trigger); if (!dependent) prior.refresh(trigger) },
    }
    return <blockRegistry.chart pendingScript={pendingScript} document={context.document}
        onPoint={onPoint} comparison={comparison} commitChart={commitChart} readOnly={context.scope.kind === "version"} component={component} query={query} source={source} result={combined}
        time={timed ? time : undefined} onBudget={timed && !scripted ? setTargetPoints : undefined}
        window={calendar} today={result.calendar?.today ?? result.today}
        changeTime={timed && context.scope.kind !== "version" ? navigate : undefined} />
}
