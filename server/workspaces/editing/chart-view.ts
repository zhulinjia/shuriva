import { isDeepStrictEqual } from "node:util"
import { rangeKey } from "../../../shared/calendar-days.js"
import type { ChartTime } from "../../../shared/schemas/workspace-blocks/chart.js"
import type { WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import type { WorkspaceOperation } from "./schemas/operations.js"
import type { ConcreteEdits } from "./schemas/edit-commands.js"
import { retainChartNames, sameSeriesFields } from "./chart-series.js"

type Component = WorkspaceDocument["components"][number]

function sameTime(before?: ChartTime, after?: ChartTime) {
    return (before?.range && rangeKey(before.range)) === (after?.range && rangeKey(after.range)) &&
        before?.unit === after?.unit && (before?.fill ?? "gap") === (after?.fill ?? "gap")
}

export function sameChartData(source: Component, item: Component) {
    return source.type === "chart" && item.type === "chart" && source.queryId === item.queryId &&
        source.xField === item.xField && source.yField === item.yField && sameSeriesFields(source, item) && sameTime(source.time, item.time) &&
        isDeepStrictEqual(source.period, item.period) && isDeepStrictEqual(source.pageFilters, item.pageFilters) && isDeepStrictEqual(source.analysis, item.analysis)
}

// Only an unambiguous view of the same chart data can inherit settings.
export function chartViewSource(current: WorkspaceDocument, item: Extract<Component, { type: "chart" }>, plan: ConcreteEdits) {
    const sources = current.components.filter((c) => c.type === "chart" && c.queryId === item.queryId &&
        c.xField === item.xField && c.yField === item.yField && sameSeriesFields(c, item) && plan.actions.some((view) =>
            (view.kind === "copy" || view.kind === "addView") && view.targetId === c.id && (!view.outputId || view.outputId === item.id) &&
            (view.kind === "copy" ? c.chartType : view.chartType) === item.chartType))
    const [source] = sources
    if (sources.length === 1 && source?.type === "chart") return source
}

export function retainViewConfig(current: WorkspaceDocument, operations: WorkspaceOperation[], plan: ConcreteEdits) {
    const views = plan.actions.filter((a) => a.kind === "copy" || a.kind === "addView")
    if (!views.length) return
    const local = new Set(operations.flatMap((op) => op.type === "query.add" ? [op.query.id] : []))
    for (const operation of operations) {
        if (operation.type !== "component.add") continue
        const item = operation.component
        if (item.type !== "chart" || local.has(item.queryId)) continue
        const source = chartViewSource(current, item, plan)
        if (!source) continue
        retainChartNames(source, item)
        if (source.appearance) item.appearance = { ...source.appearance, ...item.appearance }
        if (source.analysis) item.analysis = { ...source.analysis, ...item.analysis }
        if (source.period && !item.period) item.period = source.period
        if (source.time && (!item.time?.range || isDeepStrictEqual(item.time.range, source.time.range))) item.time = { ...source.time, ...item.time }
    }
}

