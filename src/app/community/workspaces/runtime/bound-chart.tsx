import { useState } from "react"
import type { ChartProps } from "@/components/workspace-blocks/chart/chart-block"
import type { WorkspaceQuery, WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { BlockConfig } from "@/components/workspace-blocks/shared/types"
import { chartComparison, comparisonRead } from "@/components/workspace-blocks/chart/comparison"
import { blockRegistry } from "@/components/workspace-blocks/registry"
import { interval, preciseWindow, type ChartViewTime } from "@/components/workspace-blocks/chart/calendar"
import { useChartTime } from "./use-chart-time"
import { useWorkspaceComponent, type QueryContext } from "./use-workspace-component"

export default function BoundChart({ component, query, source, context, commitChart, link, onPoint }: {
    link?: WorkspaceRuntimeParams["link"]; onPoint?: ChartProps["onPoint"]
    component: BlockConfig<"chart">; query: WorkspaceQuery; source?: string; context: QueryContext; commitChart?: (chart: BlockConfig<"chart">) => void
}) {
    const { timed, time, changeTime, automatic, chart, ready, onBudget } = useChartTime(component, query)
    const [restoredOn, setRestoredOn] = useState<string>()
    const result = useWorkspaceComponent(context, component.id, { chart, link }, { enabled: ready, pageInfo: true })
    const restored = time.anchor !== undefined && !time.clip
    function navigate(next: ChartViewTime) {
        setRestoredOn(next.anchor !== undefined && !next.clip ? result.today : undefined)
        changeTime(next)
    }
    // Returning to the original view reproduces the displayed interval.
    // The next refresh or midnight resumes the live rolling rule.
    if (restored && restoredOn && result.today && restoredOn !== result.today) {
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
    const primary = restored ? { ...result, refresh: () => navigate({ ...time, anchor: undefined }) } : result
    const current = !comparisonQuery ? primary : {
        ...primary,
        refresh: (trigger?: "automatic") => { primary.refresh(trigger); if (!dependent) prior.refresh(trigger) },
    }
    const paused = waiting ? "正在查询对比时段…" : undefined
    return <blockRegistry.chart document={context.document} {...chartComparison(component, query, time, current, comparisonQuery, prior, paused)}
        onPoint={onPoint} commitChart={commitChart} readOnly={history} component={component} query={query} source={source}
        time={timed ? time : undefined} onBudget={onBudget}
        window={calendar} today={result.calendar?.today ?? result.today}
        changeTime={timed && context.scope.kind !== "version" ? navigate : undefined} />
}
