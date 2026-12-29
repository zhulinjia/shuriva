import type { WorkspaceQuery, WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import type { BlockResult } from "../shared/types.js"
import { analyze } from "./analysis.js"
import { defaultTime, interval } from "./calendar.js"
import { projectSeries, type Chart } from "./series.js"

type Frame = { calendar?: BlockResult["calendar"]; grain?: BlockResult["grain"]; hasMore?: boolean }

export function chartFrame(params: WorkspaceRuntimeParams, read: Frame) {
    return { params: params.chart, calendar: read.calendar, grain: read.grain, hasMore: read.hasMore }
}

// Reuse the plot's exact decimal arithmetic for aggregates of an authorized
// value. Never fabricate row/page inputs, or include another column's values.
export function derivedInputs(chart: Chart, query: WorkspaceQuery, rows: WorkspaceQueryRow[], target: string,
    frame?: ReturnType<typeof chartFrame>) {
    const settings = chart.analysis
    const timed = query.timeAxis?.as === chart.xField
    const dimension = target === chart.xField
    const measure = target === chart.yField
    const series = chart.series?.some(item => item.field === target)
    if (!timed && (!measure || !(settings?.summary || settings?.cumulative || settings?.movingAverage))) return []
    if (!dimension && !measure && !series) return []
    const time = { ...defaultTime(chart.time, query.timeAxis?.unit), ...frame?.params }
    const window = timed ? interval(time, frame?.calendar, frame?.grain) : undefined
    const partial = !!frame?.hasMore || query.offset > 0
    const plot = projectSeries({ ...chart, transforms: undefined }, rows, undefined, time, window, partial)
    const values = new Set<string>()
    for (const slot of plot.slots) {
        if (dimension && slot.key && slot.indices.every(index => index === undefined)) values.add(slot.key)
        if (plot.metrics.some(({ field, index }) => field === target && slot.indices[index] === undefined && slot.values[index] === 0)) values.add("0")
    }
    if (measure && settings) analyze(plot, chart, partial, raw => {
        values.add(raw)
        return raw
    })
    return [...values]
}
