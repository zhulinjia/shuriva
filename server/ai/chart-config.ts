import { isDeepStrictEqual } from "node:util"
import { chartAppearanceOptions, chartTypeNames } from "../../shared/schemas/workspace-blocks/chart.js"
import { defaultWarningOperator } from "../../shared/schemas/workspace-blocks/warning.js"
import { restoreProjectedTime, sameBucket } from "./time-projection.js"
import { querySchema, type WorkspaceDocument, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { chartReferenceSchema, type Proposal } from "./schemas/workspace-tool-input.js"
import { retainChartNames } from "../workspaces/editing/chart-series.js"
import { chartViewSource } from "../workspaces/editing/chart-view.js"
import type { ConcreteEdits } from "../workspaces/editing/schemas/edit-commands.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { draftIssue } from "./validation-feedback.js"

type Component = WorkspaceDocument["components"][number]
type Chart = Extract<Component, { type: "chart" }>

// User-entered captions are not needed for a style change.
export function publicAppearance(chart: Chart) {
    const { appearance } = chart
    if (!appearance) return
    const { xTitle: _x, yTitle: _y, ...style } = appearance
    const options = chartAppearanceOptions(chart)
    for (const key of Object.keys(style) as (keyof typeof style)[]) if (!options[key]) delete style[key]
    if (Object.keys(style).length) return style
}

const unsupported = {
    grid: "当前图形不支持自定义网格线。",
    labels: "当前图形不支持切换常驻数据标签。",
    height: "当前图形不支持自定义绘图区高度。",
    smooth: "平滑曲线只适用于折线、面积或包含这些曲线的图表。",
    legend: "图例需要多个指标、分组系列或额外的分析曲线。",
}

// Check the effective chart after combining edits. Unrelated edits, copies
// and view changes may carry settings saved for another chart type.
export function chartAppearanceIssues(document: WorkspaceDocument, previous: WorkspaceDocument | null, plan?: ConcreteEdits) {
    const issues: WorkspaceDraftIssue[] = []
    for (const [index, item] of document.components.entries()) {
        if (item.type !== "chart" || !item.appearance) continue
        const options = chartAppearanceOptions(item)
        const source = previous?.components.find(c => c.id === item.id) ??
            (previous && plan ? chartViewSource(previous, item, plan) : undefined)
        for (const key of Object.keys(unsupported) as (keyof typeof unsupported)[]) {
            const value = item.appearance[key]
            if (value === undefined || options[key] || (source?.type === "chart" && value === source.appearance?.[key])) continue
            issues.push(draftIssue("invalid_document", ["components", index, "appearance", key],
                `${chartTypeNames[item.chartType]}不支持当前的 ${key} 设置。${unsupported[key]}请省略此项或调整图形配置。`))
        }
    }
    return issues
}

export function publicAnalysis(analysis: Chart["analysis"]) {
    if (!analysis) return
    const { target: _target, warning: _warning, warningOperator: _operator, ...visible } = analysis
    if (Object.keys(visible).length) return visible
}

function sameMeasure(before: WorkspaceQuery | undefined, after: WorkspaceQuery, field: string) {
    return before && isDeepStrictEqual(before.annotations?.measures?.find((m) => m.as === field), after.annotations?.measures?.find((m) => m.as === field)) &&
        isDeepStrictEqual(before.annotations?.dimensions, after.annotations?.dimensions)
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
            const analysis = { ...prior.analysis, ...item.analysis }
            if (item.analysis?.anomaly === false) delete analysis.anomalyMultiplier
            Object.assign(config, { analysis })
        }
        if (prior.yField === item.yField && !item.splitBy) {
            if (prior.series) {
                const old = new Map(prior.series.map((s) => [s.field, s]))
                item.series = (item.series ?? prior.series).map((s) => ({ ...old.get(s.field), ...s }))
                retainChartNames(prior, item)
                Object.assign(config, { series: item.series })
                if (item.fieldLabels) Object.assign(config, { fieldLabels: item.fieldLabels })
                else Reflect.deleteProperty(config, "fieldLabels")
            }
            if (prior.splitBy && query.annotations?.dimensions?.includes(prior.splitBy)) Object.assign(config, { splitBy: prior.splitBy })
        }
        return config
    })
    return { ...restored, components }
}

// Private thresholds are restored from the saved document, never from prose.
// A changed binding must supply its own settings or explicitly clear them.
export function validateRetainedValues(document: WorkspaceDocument, current: WorkspaceDocument | null): WorkspaceDraftIssue | undefined {
    if (!current) return
    const conflict = (index: number, ...path: string[]) => draftIssue("invalid_binding", ["components", index, ...path],
        "原有私密阈值不能沿用到新的查询、字段或预警方向。请保留原绑定，或清除旧设置再提交。")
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
            if (item.analysis.warning !== undefined && item.analysis.warning === source.analysis.warning &&
                (source.analysis.warningOperator ?? defaultWarningOperator) !== (item.analysis.warningOperator ?? defaultWarningOperator)) {
                return conflict(index, "analysis", "warningOperator")
            }
            if (source.queryId === item.queryId && source.xField === item.xField && source.yField === item.yField &&
                query && sameBucket(before, query) && sameMeasure(before, query, item.yField)) continue
            for (const key of ["target", "warning"] as const) {
                if (item.analysis[key] !== undefined && item.analysis[key] === source.analysis[key]) return conflict(index, "analysis", key)
            }
        }
    }
}
