import { isDeepStrictEqual as equal } from "node:util"
import { rangeKey } from "../../shared/calendar-days.js"
import { isPlainRowsQuery, type WorkspaceQuery } from "../../shared/schemas/workspace-query.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { EditTarget } from "../workspaces/editing/operations.js"
import type { Editor } from "./candidate-editor.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { redactFilters } from "./workspace-filter-values.js"

type Table = Extract<WorkspaceDocument["components"][number], { type: "table" }>
type Chart = Extract<WorkspaceDocument["components"][number], { type: "chart" }>

function matchesRows(source: WorkspaceQuery, query: WorkspaceQuery) {
    if (!isPlainRowsQuery(source) || source.datasourceId !== query.datasourceId || source.table !== query.table) return false
    if (!query.aggregates || !query.groupBy || query.metricId || query.lookup || query.distinct || query.having?.length) return false
    const fields = new Set(source.fields)
    const bucket = query.timeBucket
    return query.aggregates.every(a => fields.has(a.field)) &&
        query.groupBy.every(key => fields.has(bucket && key === bucket.as ? bucket.field : key))
}

function samePeriod(table: Table, chart: Chart, query: WorkspaceQuery) {
    if (chart.time?.range && chart.period) return false
    const actual = chart.time?.range ? { field: query.timeBucket?.field, range: chart.time.range } : chart.period
    return actual?.field === table.period?.field && rangeKey(actual?.range) === rangeKey(table.period?.range)
}

function needsConfirmation(table: Table, chart: Chart, query: WorkspaceQuery) {
    return !samePeriod(table, chart, query) || !equal(table.pageFilters, chart.pageFilters) || table.controls?.some(c => c.defaultValue !== undefined) ||
        table.pageFilters?.some(c => c.defaultValue !== undefined)
}

export function matchesTableView(table: Table, source: WorkspaceQuery, chart: Chart,
    before: WorkspaceDocument, result: WorkspaceDocument) {
    const query = result.queries.find(q => q.id === chart.queryId)
    if (!query || needsConfirmation(table, chart, query)) return false
    if (source.id === chart.queryId) return true
    if (before.queries.some(q => q.id === chart.queryId)) return false
    return matchesRows(source, query) && equal(query.filters, source.filters)
}

export function inheritedTableRange(current: WorkspaceDocument | null, document: WorkspaceDocument, chart: Chart, plan?: EditPlan) {
    if (!current || current.components.some(c => c.id === chart.id)) return
    const view = plan?.actions.find(a => a.kind === "addView" && a.chartType === chart.chartType)
    const table = view?.kind === "addView" && current.components.find(c => c.id === view.targetId)
    if (!table || table.type !== "table" || !table.period) return
    const source = current.queries.find(q => q.id === table.queryId)
    if (source && matchesTableView(table, source, chart, current, document)) return table.period.range
}

function inheritPeriod(table: Table, chart: Chart, query: WorkspaceQuery) {
    if (!table.period || chart.time?.range || chart.period && !samePeriod(table, chart, query)) return
    if (query.timeBucket?.as === chart.xField) {
        if (query.timeBucket.field !== table.period.field) return
        delete chart.period
        chart.time = { ...chart.time, range: table.period.range }
    } else chart.period = table.period
}

// Only a single, unambiguous addition can inherit private conditions. Give it
// fresh query-bound tokens. The original tokens still cannot change owners.
export function bindTableView(editor: Editor, plan: EditPlan | undefined, target: EditTarget, document: WorkspaceDocument,
    base: ReturnType<typeof redactFilters>): ReturnType<typeof redactFilters> | WorkspaceDraftIssue[] {
    const action = plan?.actions.length === 1 && plan.actions[0]
    const { original, protectedDraft } = editor
    if (!original || editor.remainder || !action || action.kind !== "addView" || target.type !== "structure") return base
    const table = original.components.find(c => c.id === action.targetId)
    if (table?.type !== "table" || table.rowsFrom || table.subview) return base
    const source = original.queries.find(q => q.id === table.queryId)
    const queries = target.operations.filter(o => o.type === "query.add")
    const charts = target.operations.filter(o => o.type === "component.add")
    const add = queries.length === 1 && queries[0]
    const chart = charts.length === 1 && charts[0]?.component
    if (!source || !chart || chart.type !== "chart") return base
    const query = document.queries.find(q => q.id === chart.queryId)
    const view = document.components.find(c => c.id === chart.id)
    if (!query || view?.type !== "chart") return base
    if (source.id === chart.queryId || add && add.query.id === chart.queryId && matchesRows(source, query)) {
        inheritPeriod(table, view, query)
        inheritPeriod(table, chart, query)
    }
    if (needsConfirmation(table, view, query)) {
        return [{ code: "unconfirmed_query_value", path: ["components", "controls"],
            message: "原表和新图的筛选范围不一致。请说明新图应按哪些条件统计，或明确新建一张独立统计图。" }]
    }
    if (!add || chart.queryId !== add.query.id || !matchesRows(source, add.query) ||
        original.queries.some(q => q.id === add.query.id)) return base
    const masked = protectedDraft.current?.queries.find(q => q.id === source.id)
    if (!source.filters.length || add.query.filters.length && !equal(add.query.filters, masked?.filters)) return base
    const inherited = redactFilters({ ...original, queries: [{ ...add.query, filters: source.filters }], components: [] })
    query.filters = inherited.current!.queries[0]!.filters
    add.query.filters = query.filters
    return { ...base, values: new Map([...base.values, ...inherited.values]) }
}
