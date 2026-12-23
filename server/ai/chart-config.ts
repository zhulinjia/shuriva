import { isDeepStrictEqual } from "node:util"
import { rangeKey } from "../../shared/calendar-days.js"
import { restoreProjectedTime, sameBucket } from "./time-projection.js"
import type { ChartTime } from "../../shared/schemas/workspace-blocks/chart.js"
import { querySchema, type WorkspaceDocument, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { WorkspaceOperation } from "../workspaces/editing/schemas/operations.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import { chartReferenceSchema, type Proposal } from "./schemas/workspace-tool-input.js"
import { sameSeriesFields } from "./chart-series.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"

type Component = WorkspaceDocument["components"][number]
type Chart = Extract<Component, { type: "chart" }>

function sameTime(before?: ChartTime, after?: ChartTime) {
    return (before?.range && rangeKey(before.range)) === (after?.range && rangeKey(after.range)) &&
        before?.unit === after?.unit && (before?.fill ?? "gap") === (after?.fill ?? "gap")
}

export function sameChartData(source: Component, item: Component) {
    return source.type === "chart" && item.type === "chart" && source.queryId === item.queryId &&
        source.xField === item.xField && source.yField === item.yField && sameSeriesFields(source, item) && sameTime(source.time, item.time) &&
        isDeepStrictEqual(source.period, item.period) && isDeepStrictEqual(source.pageFilters, item.pageFilters) && isDeepStrictEqual(source.analysis, item.analysis)
}

// User-entered captions and unit text are not needed for a style change.
export function publicAppearance(appearance: Chart["appearance"]) {
    if (!appearance) return
    const { unit: _unit, xTitle: _x, yTitle: _y, ...style } = appearance
    if (Object.keys(style).length) return style
}

export function publicAnalysis(analysis: Chart["analysis"]) {
    if (!analysis) return
    const { target: _target, warning: _warning, ...visible } = analysis
    if (Object.keys(visible).length) return visible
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

function sameMeasure(before: WorkspaceQuery | undefined, after: WorkspaceQuery, field: string) {
    return before && isDeepStrictEqual(before.aggregates?.find((m) => m.as === field), after.aggregates?.find((m) => m.as === field)) &&
        isDeepStrictEqual(before.groupBy, after.groupBy)
}

// A replacement may echo a projected time setting or omit it. Restore the private
// bounds before validating the entire document, only on the original time field.
export function retainChartConfig(current: WorkspaceDocument, candidate: Proposal["candidate"]) {
    if (!current.components.some((item) => item.type === "chart" || "period" in item && item.period || "kpi" in item && item.kpi || item.type === "table" && item.recordView?.kind === "alert") ||
        !Array.isArray(candidate.components) || !Array.isArray(candidate.queries)) return candidate
    const queries = candidate.queries.map((value: unknown) => querySchema.safeParse(value).data)
    const restored = restoreProjectedTime(current, candidate, queries)
    if (!Array.isArray(restored.components)) return candidate
    const components = restored.components.map((value: unknown) => {
        if (value && typeof value === "object" && "id" in value && "type" in value && "queryId" in value) {
            const previous = current.components.find(c => c.id === value.id)
            if (previous?.type === "table" && previous.recordView?.kind === "alert" && value.type === "table" &&
                previous.queryId === value.queryId && "recordView" in value && typeof value.recordView === "object" &&
                value.recordView && "kind" in value.recordView && value.recordView.kind === "alert") {
                return { ...value, recordView: { threshold: previous.recordView.threshold, ...value.recordView } }
            }
            if (previous && "kpi" in previous && previous.kpi && previous.type === value.type && previous.queryId === value.queryId &&
                (previous.type === "count" || "field" in value && value.field === previous.field)) {
                const patch = "kpi" in value ? value.kpi : undefined
                if (patch === undefined || patch && typeof patch === "object" && !Array.isArray(patch)) {
                    return { ...value, kpi: { ...previous.kpi, ...patch } }
                }
            }
        }
        const item = chartReferenceSchema.safeParse(value).data
        if (!item || !value || typeof value !== "object") return value
        const prior = current.components.find((other) => other.id === item.id)
        if (prior?.type !== "chart" || item.queryId !== prior.queryId || item.xField !== prior.xField) return value
        const query = queries.find((q) => q?.id === item.queryId)
        const before = current.queries.find((q) => q.id === prior.queryId)
        if (!query || !sameBucket(before, query)) return value
        const config = { ...value }
        if (prior.time && (!item.time?.range || isDeepStrictEqual(item.time.range, prior.time.range))) {
            Object.assign(config, { time: { ...prior.time, ...item.time } })
        }
        if (prior.appearance && prior.yField === item.yField) {
            Object.assign(config, { appearance: { ...prior.appearance, ...item.appearance } })
        }
        if (prior.analysis && prior.yField === item.yField && sameMeasure(before, query, item.yField)) {
            Object.assign(config, { analysis: { ...prior.analysis, ...item.analysis } })
        }
        if (prior.yField === item.yField && !item.splitBy) {
            if (prior.series) {
                const old = new Map(prior.series.map((s) => [s.field, s]))
                const series = item.series?.map((s) => ({ ...old.get(s.field), ...s })) ?? prior.series
                Object.assign(config, { series })
            }
            if (prior.splitBy && query.groupBy?.includes(prior.splitBy)) Object.assign(config, { splitBy: prior.splitBy })
        }
        return config
    })
    return { ...restored, components }
}

// Private thresholds are restored from the saved document, never from prose.
// A changed binding must supply its own settings or explicitly clear them.
export function validateRetainedValues(document: WorkspaceDocument, current: WorkspaceDocument | null): WorkspaceDraftIssue | undefined {
    if (!current) return
    const conflict = (index: number, ...path: string[]): WorkspaceDraftIssue => ({
        code: "invalid_binding", repairable: true, path: ["components", index, ...path],
        message: "原有私密阈值不能沿用到新的查询、字段或预警方向。请保留原绑定，或清除旧设置再提交。",
    })
    for (const [index, item] of document.components.entries()) {
        if (item.type === "placeholder") continue
        const source = current.components.find(c => c.id === item.id)
        if (!source || source.type !== item.type) continue
        const query = document.queries.find(q => q.id === item.queryId)
        const before = current.queries.find(q => q.id === source.queryId)
        const sameQuery = item.queryId === source.queryId && isDeepStrictEqual(before, query)
        if (item.type === "table" && source.type === "table" && source.recordView?.kind === "alert" &&
            item.recordView?.kind === "alert" && source.recordView.threshold === item.recordView.threshold &&
            (!sameQuery || !isDeepStrictEqual(source.recordView, item.recordView))) {
            return conflict(index, "recordView", "threshold")
        }
        if ((item.type === "metric" || item.type === "count") && (source.type === "metric" || source.type === "count") &&
            source.kpi && item.kpi) {
            const same = sameQuery && (source.type === "metric" && item.type === "metric" ? source.field === item.field :
                source.type === "count" && item.type === "count" && isDeepStrictEqual(source.filters, item.filters))
            for (const key of ["target", "baseline"] as const) {
                if (!same && item.kpi[key] !== undefined && item.kpi[key] === source.kpi[key]) return conflict(index, "kpi", key)
            }
            if (item.kpi.warning && item.kpi.warning.value === source.kpi.warning?.value &&
                (!same || item.kpi.warning.operator !== source.kpi.warning.operator)) return conflict(index, "kpi", "warning")
        }
        if (item.type === "chart" && source.type === "chart" && item.analysis && source.analysis) {
            if (source.queryId === item.queryId && source.xField === item.xField && source.yField === item.yField &&
                query && sameBucket(before, query) && sameMeasure(before, query, item.yField)) continue
            for (const key of ["target", "warning"] as const) {
                if (item.analysis[key] !== undefined && item.analysis[key] === source.analysis[key]) return conflict(index, "analysis", key)
            }
        }
    }
}
