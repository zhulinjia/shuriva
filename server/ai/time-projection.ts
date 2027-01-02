import { isDeepStrictEqual } from "node:util"
import type { Period, TimeRange } from "../../shared/schemas/time-range.js"
import type { ChartTime } from "../../shared/schemas/workspace-blocks/chart.js"
import { chartFieldLabels } from "../../shared/schemas/workspace-blocks/statistic-labels.js"
import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { ConcreteEdits } from "../workspaces/editing/schemas/edit-commands.js"
import type { Proposal } from "./schemas/workspace-tool-input.js"
import { privateDates, containsPrivateDate } from "./time-evidence.js"

// A marker identifies private bounds. Only the original component may inherit them.
function publicRange(range: TimeRange) {
    return range.type === "fixed" ? { type: "fixed" } : range
}

export function publicPeriod({ field, range }: Period) {
    return { field, range: publicRange(range) }
}

export function publicChartTime({ range, unit, fill }: ChartTime) {
    return { ...(range && { range: publicRange(range) }), ...(unit && { unit }), ...(fill && { fill }) }
}

function object(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value)
}

const hidden = "指定时段"
const captions = new Set(["title", "description", "label", "tab", "text", "hint", "group"])

// Redact the completed projection so newly exposed labels, panel text and
// summaries cannot repeat private bounds, regardless of nesting.
export function publicTimeCaptions<T extends object>(document: WorkspaceDocument, visible: T): T {
    const dates = privateDates(document)
    if (!dates.size) return visible
    function mask(node: object) {
        for (const [key, value] of Object.entries(node)) {
            if (key === "queries") continue
            if (captions.has(key) && typeof value === "string" && containsPrivateDate(value, dates)) Reflect.set(node, key, hidden)
            else if (value && typeof value === "object") mask(value)
        }
    }
    const result = structuredClone(visible)
    mask(result)
    return result
}

// An echoed marker can retain only a caption on its original owner.
// Never turn it into a value, filter, field name or new binding.
function restoreCaptions(node: unknown, previous: unknown, dates: Set<string>) {
    if (Array.isArray(node) && Array.isArray(previous)) {
        for (const [i, item] of node.entries()) {
            const key = object(item) && ("id" in item ? "id" : "field" in item ? "field" : undefined)
            const prior = key ? previous.find(value => object(value) && value[key] === item[key]) : previous[i]
            restoreCaptions(item, prior, dates)
        }
    }
    if (!object(node) || !object(previous)) return
    for (const key of ["type", "id", "queryId", "field"]) if (node[key] !== previous[key]) return
    for (const [key, value] of Object.entries(node)) {
        const prior = previous[key]
        if (captions.has(key) && value === hidden && typeof prior === "string" && containsPrivateDate(prior, dates)) node[key] = prior
        else if (value && typeof value === "object") restoreCaptions(value, prior, dates)
    }
}

// A projected marker alone is never executable. Resolve it only for a
// planned copy or view. The restored bounds remain tied to the source binding.
export function restoreViewRanges(current: WorkspaceDocument, candidate: Proposal["candidate"], plan: ConcreteEdits) {
    const views = plan.actions.filter(a => a.kind === "copy" || a.kind === "addView")
    if (!views.length || !Array.isArray(candidate.operations)) return candidate
    const operations: unknown[] = candidate.operations
    const local = new Set(operations.flatMap(op => object(op) && op.type === "query.add" && object(op.query) ? [op.query.id] : []))
    return { ...candidate, operations: operations.map(op => {
        if (!object(op) || op.type !== "component.add" || !object(op.component)) return op
        const item = op.component
        if (item.type !== "chart") return op
        const sources = current.components.filter(c => views.some(view => {
            if (view.targetId !== c.id || view.outputId && view.outputId !== item.id) return false
            if (c.type === "table") return view.kind === "addView" && item.chartType === view.chartType && (!!view.outputId || views.length === 1)
            return c.type === "chart" && c.queryId === item.queryId && !local.has(item.queryId) &&
                c.xField === item.xField && c.yField === item.yField && (view.kind === "copy" ? c.chartType : view.chartType) === item.chartType
        }))
        const [source] = sources
        if (sources.length !== 1 || !source || source.type === "placeholder") return op
        const range = source.period?.range ?? (source.type === "chart" && source.time?.range)
        if (!range || range.type !== "fixed") return op
        function retainedLabels() {
            if (source?.type !== "chart" || !Array.isArray(item.fieldLabels) || !Array.isArray(item.series)) return
            const fields = item.series.map(s => object(s) && s.field)
            if (!isDeepStrictEqual(fields, source.series?.map(s => s.field))) return
            const fieldLabels = structuredClone(item.fieldLabels)
            restoreCaptions(fieldLabels, chartFieldLabels(source), privateDates(current))
            return { fieldLabels }
        }
        if (source.period && isDeepStrictEqual(item.period, publicPeriod(source.period))) {
            return { ...op, component: { ...item, ...retainedLabels(), period: source.period } }
        }
        if (object(item.time) && isDeepStrictEqual(item.time.range, publicRange(range))) {
            return { ...op, component: { ...item, ...retainedLabels(), time: { ...item.time, range } } }
        }
        return op
    }) }
}

export function sameBucket(before?: WorkspaceQuery, after?: WorkspaceQuery) {
    return before && after && before.datasourceId === after.datasourceId && before.table === after.table &&
        isDeepStrictEqual(before.timeAxis, after.timeAxis) && before.sql === after.sql
}

function restoreTime(value: unknown, current: WorkspaceDocument, queries: (WorkspaceQuery | undefined)[]) {
    if (!value || typeof value !== "object" || !("id" in value) || !("type" in value) || !("queryId" in value)) return value
    const prior = current.components.find(c => c.id === value.id)
    if (!prior || prior.type === "placeholder" || prior.type !== value.type || prior.queryId !== value.queryId) return value
    const before = current.queries.find(q => q.id === prior.queryId)
    const after = queries.find(q => q?.id === prior.queryId)
    if (!sameBucket(before, after)) return value
    if (prior.period && (!("period" in value) || isDeepStrictEqual(value.period, publicPeriod(prior.period)))) {
        return { ...value, period: prior.period }
    }
    if (prior.type === "chart" && prior.time?.range?.type === "fixed" && "xField" in value && value.xField === prior.xField &&
        "time" in value && value.time && typeof value.time === "object" && "range" in value.time &&
        isDeepStrictEqual(value.time.range, publicRange(prior.time.range))) {
        return { ...value, time: { ...value.time, range: prior.time.range } }
    }
    return value
}

export function restoreProjectedTime(current: WorkspaceDocument, candidate: Proposal["candidate"], queries: (WorkspaceQuery | undefined)[]) {
    if (!Array.isArray(candidate.components)) return candidate
    const dates = privateDates(current)
    // A binding named :title or :label is a SQL parameter, never a caption.
    // Keep the complete query array outside the caption restoration pass.
    const { queries: _queries, ...surface } = candidate
    const replacement = dates.size ? structuredClone(surface) : surface
    // Layout nodes use their own identity and per-panel tab mapping.
    if (dates.size) {
        const { layout: _layout, ...captionsOnly } = replacement
        const components = current.components.map(c => c.type === "chart" ? { ...c, fieldLabels: chartFieldLabels(c) } : c)
        restoreCaptions(captionsOnly, { ...current, components }, dates)
        Object.assign(replacement, captionsOnly)
    }
    const components = (replacement.components as unknown[]).map(raw => restoreTime(raw, current, queries))
    return { ...candidate, ...replacement, components }
}
