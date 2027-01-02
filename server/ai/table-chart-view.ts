import { isDeepStrictEqual as equal } from "node:util"
import { rangeKey } from "../../shared/calendar-days.js"
import { type WorkspaceQuery } from "../../shared/schemas/workspace-query.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { EditTarget } from "../workspaces/editing/operations.js"
import type { Editor } from "./candidate-editor.js"
import type { ConcreteEdits } from "../workspaces/editing/schemas/edit-commands.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { redactFilters } from "./workspace-filter-values.js"

type Table = Extract<WorkspaceDocument["components"][number], { type: "table" }>
type Chart = Extract<WorkspaceDocument["components"][number], { type: "chart" }>

function matchesRows(source: WorkspaceQuery, query: WorkspaceQuery) {
    return source.datasourceId === query.datasourceId && source.table === query.table
}

function samePeriod(table: Table, chart: Chart, query: WorkspaceQuery) {
    if (chart.time?.range && chart.period) return false
    const actual = chart.time?.range ? { field: query.timeAxis?.field, range: chart.time.range } : chart.period
    return actual?.field === table.period?.field && rangeKey(actual?.range) === rangeKey(table.period?.range)
}

function needsConfirmation(table: Table, chart: Chart, query: WorkspaceQuery) {
    return !samePeriod(table, chart, query) || !equal(table.pageFilters, chart.pageFilters) || table.controls?.some(c => c.defaultValue !== undefined) ||
        table.pageFilters?.some(c => c.defaultValue !== undefined)
}

export function matchesTableView(table: Table, source: WorkspaceQuery, chart: Chart,
    before: WorkspaceDocument, result: WorkspaceDocument) {
    const query = result.queries.find(q => q.id === chart.queryId)
    if (!query || table.rowsFrom || table.subview || needsConfirmation(table, chart, query)) return false
    if (source.id === chart.queryId) return true
    if (before.queries.some(q => q.id === chart.queryId)) return false
    return matchesRows(source, query) && equal(query.filters, source.filters)
}

function inheritPeriod(table: Table, chart: Chart, query: WorkspaceQuery) {
    if (!table.period || chart.time?.range || chart.period && !samePeriod(table, chart, query)) return
    if (query.timeAxis?.as === chart.xField) {
        if (query.timeAxis.field !== table.period.field) return
        delete chart.period
        chart.time = { ...chart.time, range: table.period.range }
    } else chart.period = table.period
}

// A new view never acquires private query conditions from a different SQL definition.
export function bindTableView(editor: Editor, plan: ConcreteEdits | undefined, target: EditTarget, document: WorkspaceDocument,
    base: ReturnType<typeof redactFilters>): ReturnType<typeof redactFilters> | WorkspaceDraftIssue[] {
    const { original } = editor
    if (!original || editor.remainder || !plan || target.type !== "structure") return base
    for (const action of plan.actions) {
        if (action.kind !== "addView" || !action.outputId) continue
        const table = original.components.find(c => c.id === action.targetId)
        if (table?.type !== "table" || table.rowsFrom || table.subview) continue
        const source = original.queries.find(q => q.id === table.queryId)
        const queries = target.operations.filter(o => o.type === "query.add")
        const charts = target.operations.filter(o => o.type === "component.add")
        const chart = charts.find(op => op.component.id === action.outputId)?.component
        if (!source || !chart || chart.type !== "chart") continue
        const query = document.queries.find(q => q.id === chart.queryId)
        const view = document.components.find(c => c.id === chart.id)
        if (!query || view?.type !== "chart") continue
        if (source.id === chart.queryId || queries.some(op => op.query.id === chart.queryId) && matchesRows(source, query)) {
            inheritPeriod(table, view, query)
            inheritPeriod(table, chart, query)
        }
        if (needsConfirmation(table, view, query)) {
            return [{ code: "unconfirmed_query_value", path: ["components", "controls"],
                message: "原表和新图的筛选范围不一致。请说明新图应按哪些条件统计，或明确新建一张独立统计图。" }]
        }
    }
    return base
}
