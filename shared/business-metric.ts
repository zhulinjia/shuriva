import type { BusinessRule } from "./schemas/source-semantics.js"
import type { WorkspaceQuery } from "./schemas/workspace-query.js"
import { WORKSPACE_QUERY_ROW_LIMIT } from "./schemas/table-query.js"
import { aiFieldSelection } from "./datasource-metadata.js"
import type { DatasourcePreferences } from "./schemas/datasource-metadata.js"
import { canAggregate, canRead, fieldPolicy, tablePolicy } from "./schemas/source-access.js"

export function isMetricAllowed(rule: BusinessRule, preferences: DatasourcePreferences) {
    const { field, metric, table } = rule
    if (!field || !metric || rule.status !== "confirmed") return false
    const policy = tablePolicy(preferences.access, table)
    const selected = aiFieldSelection(preferences.aiScope)
    const allowed = (name: string) => selected(table, name) && fieldPolicy(policy, name)?.ai !== false
    const filterable = (name: string) => {
        const column = fieldPolicy(policy, name)
        return allowed(name) && canRead(policy, column) && !column?.mask && column?.filter !== false
    }
    const measure = fieldPolicy(policy, field)
    if (policy?.ai === false || !allowed(field) || !canAggregate(policy, measure)) return false
    if (!canRead(policy, measure) && (metric.fn === "min" || metric.fn === "max")) return false
    if (metric.timeField) {
        const time = fieldPolicy(policy, metric.timeField)
        if (!filterable(metric.timeField) || !canAggregate(policy, time) || time?.sort === false) return false
    }
    return metric.filters.every(f => filterable(f.field))
}

// Only the reference and public output shape belong to a workspace. Predicates stay at the source.
export function buildMetricQuery(rule: BusinessRule, datasourceId: string, id: string, daily = false): WorkspaceQuery {
    const { field, metric, table } = rule
    if (!field || !metric || rule.status !== "confirmed" || daily && !metric.timeField) {
        throw new Error("需要已确认的指标及对应的时间字段。")
    }
    return {
        id, datasourceId, table, metricId: rule.id,
        fields: daily ? ["metricDay", "metricValue"] : ["metricValue"],
        aggregates: [{ fn: metric.fn, field, as: "metricValue" }],
        ...(daily && metric.timeField && {
            groupBy: ["metricDay"],
            timeBucket: { field: metric.timeField, as: "metricDay", unit: "day" as const },
            orderBy: { field: "metricDay", direction: "asc" as const },
        }),
        filters: [], limit: daily ? WORKSPACE_QUERY_ROW_LIMIT : 1, offset: 0,
    }
}
