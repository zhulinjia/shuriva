import type { WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import type { StructureOperation } from "./schemas/operations.js"

type Chart = Extract<WorkspaceDocument["components"][number], { type: "chart" }>
type Changes = Extract<StructureOperation, { type: "component.update" }>["changes"]

function replaceSeries(component: Chart, series: Changes["series"]) {
    if (series?.length) {
        const previous = new Map(component.series?.map((item) => [item.field, item]))
        component.series = series.map(({ mark, ...item }) => {
            const next = { ...previous.get(item.field), ...item }
            if (mark === null) delete next.mark
            else if (mark) next.mark = mark
            return next
        })
    } else delete component.series
}

// Adding or removing a dimension changes the query, so its other consumers must be protected.
function updateDimension(draft: WorkspaceDocument, component: Chart, splitBy: string | null) {
    const query = draft.queries.find((q) => q.id === component.queryId)
    if (!query?.groupBy?.includes(component.xField)) return false
    const prior = component.splitBy
    if (prior || (splitBy && !query.groupBy.includes(splitBy))) {
        if (draft.components.some((item) => item !== component && item.type !== "placeholder" &&
            item.queryId === component.queryId)) return false
        if (prior) {
            query.groupBy = query.groupBy.filter((field) => field !== prior)
            query.fields = query.fields.filter((field) => field !== prior)
        }
        if (splitBy && !query.groupBy.includes(splitBy)) {
            query.groupBy.push(splitBy)
            query.fields.push(splitBy)
        }
    }
    if (splitBy) component.splitBy = splitBy
    else delete component.splitBy
    return true
}

export function patchChart(draft: WorkspaceDocument, component: Chart,
    { appearance, analysis, series, splitBy, time }: Pick<Changes, "appearance" | "analysis" | "series" | "splitBy" | "time">) {
    for (const [key, patch] of [["appearance", appearance], ["analysis", analysis]] as const) {
        if (patch === undefined) continue
        const options = patch && Object.entries({ ...component[key], ...patch }).filter(([, value]) => value != null)
        if (options?.length) component[key] = Object.fromEntries(options)
        else delete component[key]
    }
    if (series !== undefined) replaceSeries(component, series)
    if (splitBy !== undefined && splitBy !== component.splitBy && !updateDimension(draft, component, splitBy)) return false
    if (time) {
        const { range, unit, ...options } = time
        component.time = { ...component.time, ...options }
        if (unit === null) delete component.time.unit
        else if (unit) component.time.unit = unit
        if (range === null) delete component.time.range
        else if (range) component.time.range = range
    }
    return true
}
