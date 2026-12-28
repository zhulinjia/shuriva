import { isDeepStrictEqual } from "node:util"
import { rangeKey } from "../../../shared/calendar-days.js"
import type { ChartTime } from "../../../shared/schemas/workspace-blocks/chart.js"
import type { WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import type { WorkspaceOperation } from "./schemas/operations.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import { sameSeriesFields } from "./chart-series.js"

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

// A mixed plan may need a model proposal for new metrics and a second view of
// an existing chart in one batch. Only an unambiguous view can inherit settings.
export function retainViewConfig(current: WorkspaceDocument, operations: WorkspaceOperation[], plan: EditPlan) {
    const views = plan.actions.filter((a) => a.kind === "copy" || a.kind === "addView")
    if (!views.length) return
    const local = new Set(operations.flatMap((op) => op.type === "query.add" ? [op.query.id] : []))
    for (const operation of operations) {
        if (operation.type !== "component.add") continue
        const item = operation.component
        if (item.type !== "chart" || local.has(item.queryId)) continue
        const sources = current.components.filter((c) => c.type === "chart" && c.queryId === item.queryId &&
            c.xField === item.xField && c.yField === item.yField && sameSeriesFields(c, item) && views.some((view) =>
                view.targetId === c.id && (view.kind === "copy" ? c.chartType : view.chartType) === item.chartType))
        const [source] = sources
        if (sources.length !== 1 || source?.type !== "chart") continue
        if (source.appearance) item.appearance = { ...source.appearance, ...item.appearance }
        if (source.analysis) item.analysis = { ...source.analysis, ...item.analysis }
        if (source.period && !item.period) item.period = source.period
        if (source.time && (!item.time?.range || isDeepStrictEqual(item.time.range, source.time.range))) item.time = { ...source.time, ...item.time }
    }
}

