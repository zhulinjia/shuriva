import { isDeepStrictEqual } from "node:util"
import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { publicPeriod, publicChartTime } from "./time-projection.js"
import { publicAnalysis } from "./chart-config.js"
import type { DeliveryTarget } from "./schemas/delivery-target.js"

type Statistic = Extract<WorkspaceDocument["components"][number], { type: "metric" | "count" | "chart" }>

// A role only owns the settings it renders. Never include captions, thresholds,
// fixed bounds, filter values, parameters or SQL in a review request.
export function statisticEffect(c: Statistic, query: WorkspaceQuery | undefined, field?: string, role?: DeliveryTarget["role"]) {
    const chart = c.type === "chart" ? c : undefined
    const time = chart?.time
    const analysis = role === "y" ? chart?.analysis : undefined
    const visible = publicAnalysis(analysis)
    const kpi = c.type === "chart" ? undefined : c.kpi
    const measure = field && query?.annotations?.measures?.find(m => m.as === field)
    const filters = c.type === "count" ? c.filters : undefined
    const effect = {
        ...(c.period && { period: publicPeriod(c.period) }),
        ...(time && { time: publicChartTime(time) }),
        ...(visible && { analysis: visible }),
        ...(measure && { aggregate: measure.fn }),
        ...(filters?.length && { filters: filters.map(({ field, operator }) => ({ field, operator })) }),
        ...(query?.filters?.length && { queryFilters: query.filters.map(({ field, operator }) => ({ field, operator })) }),
        ...((analysis?.warning !== undefined || kpi?.warning) && { warning: true }),
        ...((analysis?.target !== undefined || kpi?.target !== undefined) && { target: true }),
        ...(kpi?.baseline !== undefined && { baseline: true }),
    }
    const local = { period: c.period, time, analysis, kpi, filters, measure,
        source: query?.datasourceId, queryId: c.queryId, sql: query?.sql, parameters: query?.parameters,
        queryFilters: query?.filters, timeAxis: query?.timeAxis, dimensions: query?.annotations?.dimensions }
    return { effect, local }
}

// No need to expand every field of a wide result to compare the exact same
// rendering inputs. This only applies without an explicit evidence request.
export function sameEffectInputs(before: WorkspaceDocument | undefined, after: WorkspaceDocument) {
    if (!before || before.components.length !== after.components.length || !isDeepStrictEqual(before.queries, after.queries)) return false
    return before.components.every((item, i) => {
        const next = after.components[i]!
        if (item === next) return true
        if (item.type === "placeholder" || next.type === "placeholder") return isDeepStrictEqual(item, next)
        return isDeepStrictEqual({ ...item, title: next.title }, next)
    })
}

export type StatisticEffect = ReturnType<typeof statisticEffect>["effect"]
