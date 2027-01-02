import { isDeepStrictEqual as equal } from "node:util"
import type { WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import { chartFieldLabels } from "../../../shared/schemas/workspace-blocks/statistic-labels.js"

type Chart = Extract<WorkspaceDocument["components"][number], { type: "chart" }>
type Names = Pick<Chart, "series" | "fieldLabels">

export function sameSeriesFields(from: Chart, to: Chart) {
    return from.splitBy === to.splitBy && equal(from.series?.map((s) => s.field), to.series?.map((s) => s.field))
}

/** A locally compiled copy and a model-proposed copy cross the same input boundary. */
export function chartModelNames(chart: Names) {
    const fieldLabels = chartFieldLabels(chart)
    return {
        ...(chart.series && { series: chart.series.map(({ label: _label, ...series }) => series) }),
        ...(fieldLabels && { fieldLabels }),
    }
}

/** Editing an existing legend should not overwrite a separate field name. */
export function renameChartSeries(component: Names, entry: { field: string; label: string }) {
    const series = component.series?.find(s => s.field === entry.field)
    if (!series?.label) return false
    series.label = entry.label
    return true
}

// An echoed fieldLabels entry can originate from an independent legend name.
// Restore the original storage location only for that same series and field.
export function retainChartNames(source: Names, item: Names) {
    if (!source.series?.some(s => s.label) || !item.series) return
    const names = new Map(item.fieldLabels?.map(entry => [entry.field, entry]))
    for (const series of item.series) {
        const prior = source.series.find(s => s.field === series.field)
        if (!prior?.label) continue
        const field = series.field
        series.label = names.get(field)?.label ?? prior.label
        const independent = source.fieldLabels?.find(entry => entry.field === field)
        if (independent) names.set(field, independent)
        else names.delete(field)
    }
    if (names.size) item.fieldLabels = [...names.values()]
    else delete item.fieldLabels
}
