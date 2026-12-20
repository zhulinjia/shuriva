import { isDeepStrictEqual } from "node:util"
import { rangeKey } from "../../shared/calendar-days.js"
import { restoreProjectedTime, sameBucket } from "./time-projection.js"
import { confirmedDateRange } from "./time-evidence.js"
import { inheritedTableRange } from "./table-chart-view.js"
import type { ChartTime } from "../../shared/schemas/workspace-blocks/chart.js"
import { querySchema, type WorkspaceDocument, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { WorkspaceOperation } from "../workspaces/editing/schemas/operations.js"
import type { DraftRequest } from "./draft-validation.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import { chartReferenceSchema, type Proposal } from "./schemas/workspace-tool-input.js"
import { sameSeriesFields } from "./chart-series.js"
import { confirmedThreshold, confirmedWarning } from "./chart-thresholds.js"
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

/** Only an existing binding or a user-supplied literal can justify private dates and thresholds. */
export function unconfirmedChartValues(document: WorkspaceDocument, current: WorkspaceDocument | null,
    request: DraftRequest, plan?: EditPlan): WorkspaceDraftIssue | undefined {
    for (const [index, item] of document.components.entries()) {
        if (item.type !== "placeholder" && item.period?.range.type === "fixed") {
            const original = current?.components.find(c => c.id === item.id)
            const source = original ?? current?.components.find(c => c.type === item.type &&
                plan?.actions.some(a => (a.kind === "copy" || a.kind === "addView") && a.targetId === c.id))
            const prior = source && source.type === item.type && source.queryId === item.queryId &&
                source.period?.field === item.period.field && sameBucket(current?.queries.find(q => q.id === source.queryId),
                    document.queries.find(q => q.id === item.queryId)) ? source.period.range : undefined
            const inherited = item.type === "chart" ? inheritedTableRange(current, document, item, plan) : undefined
            if (!confirmedDateRange(item.period.range, request, prior ?? inherited)) return {
                code: "unconfirmed_query_value", path: ["components", index, "period"],
                message: "请确认要查询的起止日期或相对时间范围。",
            }
        }
        if (item.type === "table" && item.recordView?.kind === "alert") {
            const source = current?.components.find(c => c.id === item.id)
            const retained = source?.type === "table" && source.queryId === item.queryId && isDeepStrictEqual(source.recordView, item.recordView) &&
                isDeepStrictEqual(document.queries.find(q => q.id === item.queryId), current?.queries.find(q => q.id === item.queryId))
            if (!retained && !confirmedWarning(request, item.recordView.operator, item.recordView.threshold, undefined,
                [item.title, item.recordView.valueField])) {
                return { code: "unconfirmed_query_value", path: ["components", index, "recordView", "threshold"],
                    message: "请明确高于还是低于哪个预警值，按字段原始单位填写。" }
            }
        }
        if ((item.type === "metric" || item.type === "count") && item.kpi) {
            const original = current?.components.find(c => c.id === item.id)
            const same = original && original.type === item.type && original.queryId === item.queryId &&
                (original.type === "metric" && item.type === "metric" ? original.field === item.field :
                    original.type === "count" && item.type === "count" && isDeepStrictEqual(original.filters, item.filters)) &&
                isDeepStrictEqual(document.queries.find(q => q.id === item.queryId), current?.queries.find(q => q.id === item.queryId))
            for (const key of ["target", "baseline", "warning"] as const) {
                const value = key === "warning" ? item.kpi.warning?.value : item.kpi[key]
                if (value === undefined || same && isDeepStrictEqual(original.kpi?.[key], item.kpi[key])) continue
                const format = item.type === "metric" ? item.valueFormat : undefined
                if (key === "warning" ? confirmedWarning(request, item.kpi.warning!.operator, value, format, [item.title])
                    : confirmedThreshold(request, key, value, format, [item.title])) continue
                return { code: "unconfirmed_query_value", path: ["components", index, "kpi", key],
                    message: "请提供指标的" + ({ target: "目标值", baseline: "基准值", warning: "预警值与方向（高于或低于）" })[key] + "及单位。" }
            }
        }
        if (item.type !== "chart" || (item.time?.range?.type !== "fixed" &&
            item.analysis?.target === undefined && item.analysis?.warning === undefined)) continue
        const query = document.queries.find((q) => q.id === item.queryId)
        const before = current?.queries.find((q) => q.id === item.queryId)
        const original = current?.components.find((c) => c.id === item.id)
        const copied = !original && current?.components.find((c) => sameChartData(c, item) &&
            plan?.actions.some((a) => (a.kind === "copy" || a.kind === "addView") && a.targetId === c.id))
        const source = original || copied
        const retained = source && source.type === "chart" && source.queryId === item.queryId && source.xField === item.xField &&
            sameBucket(before, query) ? source : undefined
        for (const key of ["target", "warning"] as const) {
            const value = item.analysis?.[key]
            if (value === undefined) continue
            if (retained?.analysis?.[key] === value && retained.yField === item.yField && query && sameMeasure(before, query, item.yField)) continue
            if (confirmedThreshold(request, key, value, item.valueFormat, [item.title])) continue
            return {
                code: "unconfirmed_query_value", path: ["components", index, "analysis", key],
                message: "请确认图表的" + (key === "target" ? "目标值" : "预警值") + "，注明单位，或在数值前写“原值”。",
            }
        }
        if (!item.time?.range || confirmedDateRange(item.time.range, request,
            retained?.time?.range ?? inheritedTableRange(current, document, item, plan))) continue
        return {
            code: "unconfirmed_query_value", path: ["components", index, "time"],
            message: "请确认图表的起止日期或相对时间范围。",
        }
    }
}
