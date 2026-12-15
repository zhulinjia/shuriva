import { isDeepStrictEqual as equal } from "node:util"
import { statisticFields } from "../../shared/schemas/workspace-blocks/statistic-labels.js"
import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"

type Document = Extract<WorkspaceDocument, { version: 2 }>
type Chart = Extract<Document["components"][number], { type: "chart" }>

export function sameSeriesFields(from: Chart, to: Chart) {
    return from.splitBy === to.splitBy && equal(from.series?.map((s) => s.field), to.series?.map((s) => s.field))
}

function soleConsumer(document: Document, chart: Chart) {
    return !document.components.some((c) => c.id !== chart.id && c.type !== "placeholder" && c.queryId === chart.queryId)
}

// A new measure may need another authorized projection from the same source.
// Keep every original measure, predicate, sort, limit and time bucket. Only the
// selected split dimension may be added to or removed from the grouping.
export function matchesSeriesUpdate(before: Document, result: Document, from: Chart, to: Chart,
    previous: WorkspaceQuery, next: WorkspaceQuery) {
    if (from.queryId !== to.queryId || (equal(from.series, to.series) && from.splitBy === to.splitBy)) return false
    const fields = statisticFields(to, next)
    if (!equal(from.fieldLabels?.filter((item) => fields.has(item.field)) ?? [], to.fieldLabels ?? [])) return false
    const removed = from.splitBy !== to.splitBy ? from.splitBy : undefined
    if (removed && (next.fields.includes(removed) || next.groupBy?.includes(removed))) return false
    if (equal(previous, next)) return true
    if (!soleConsumer(before, from) || !soleConsumer(result, to) || previous.distinct) return false
    const { fields: oldKeys, groupBy: oldGroups = [], aggregates: oldMeasures = [], ...oldScope } = previous
    const { fields: keys, groupBy: groups = [], aggregates: measures = [], ...scope } = next
    if (!equal(oldScope, scope) || !equal(oldMeasures, measures.slice(0, oldMeasures.length))) return false
    const desired = new Set(to.series?.map((s) => s.field))
    if (measures.slice(oldMeasures.length).some((m) => !desired.has(m.as))) return false
    const addedSplit = to.splitBy && !oldGroups.includes(to.splitBy) ? to.splitBy : undefined
    if (!equal(oldGroups.filter((key) => key !== removed), groups.filter((key) => key !== addedSplit))) return false
    return equal(oldKeys.filter((key) => key !== removed), keys.filter((key) => oldKeys.includes(key))) &&
        keys.every((key) => oldKeys.includes(key) || desired.has(key) || key === addedSplit)
}
