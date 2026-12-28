import { isDeepStrictEqual as equal } from "node:util"
import { statisticFields } from "../../../shared/schemas/workspace-blocks/statistic-labels.js"
import type { WorkspaceDocument, WorkspaceQuery } from "../../../shared/schemas/workspace.js"

type Chart = Extract<WorkspaceDocument["components"][number], { type: "chart" }>

export function sameSeriesFields(from: Chart, to: Chart) {
    return from.splitBy === to.splitBy && equal(from.series?.map((s) => s.field), to.series?.map((s) => s.field))
}

// Display edits only bind existing result fields. A SQL update requires an explicit query change.
export function matchesSeriesUpdate(from: Chart, to: Chart,
    previous: WorkspaceQuery, next: WorkspaceQuery) {
    if (from.queryId !== to.queryId || (equal(from.series, to.series) && from.splitBy === to.splitBy)) return false
    const fields = statisticFields(to, next)
    if (!equal(from.fieldLabels?.filter((item) => fields.has(item.field)) ?? [], to.fieldLabels ?? [])) return false
    return equal(previous, next)
}
