import { isDeepStrictEqual } from "node:util"
import { buildMetricQuery, isMetricAllowed } from "../../shared/business-metric.js"
import { isApiEngine, type DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { DatasourcePreferences, DatasourceSchema, SchemaRead } from "../../shared/schemas/datasource-metadata.js"
import type { BusinessRule } from "../../shared/schemas/source-semantics.js"
import { hasAccessPolicy, tablePolicy } from "../../shared/schemas/source-access.js"
import { WORKSPACE_QUERY_FILTER_LIMIT, type WorkspaceQuery } from "../../shared/schemas/workspace-query.js"
import { ServiceError } from "../errors.js"
import { effectiveAccess, guardRead } from "./access-policy.js"
import { validateFixedFilters } from "./filter-values.js"
import { resolveQueryTable, validateFilterOperands } from "./query.js"
import { currentRules, validateRules } from "./semantics.js"

function unavailable(): never {
    throw new ServiceError("forbidden", "指标未确认、结构或授权已变化，请在数据源中核对指标定义。", "workspace_metric_unavailable")
}

// Keep only definitions supported by both the physical schema and the current AI/operation scope.
// Callers must explicitly project public descriptions. This list still contains private predicates.
export function availableMetrics(schema: SchemaRead, preferences: DatasourcePreferences, engine: DatasourceEngine) {
    if (isApiEngine(engine) || !preferences.semantics?.some(r => r.metric)) return []
    const access = effectiveAccess(preferences.access, schema.tables, engine)
    const scope = { ...preferences, access }
    return currentRules({ ...schema, preferences }).filter(rule => {
        if (!rule.metric || !isMetricAllowed(rule, scope)) return false
        try {
            const query = buildMetricQuery(rule, rule.id, "definition", !!rule.metric.timeField)
            query.filters = rule.metric.filters
            const { inputTable } = resolveQueryTable(query, schema.tables, engine)
            if (hasAccessPolicy(access)) {
                if (inputTable.kind !== "table" && !(inputTable.kind === "view" && tablePolicy(access, rule.table)?.read === true)) return false
                guardRead(access, query)
            }
            query.filters.forEach(validateFilterOperands)
            validateFixedFilters(query.filters, inputTable, engine)
            return true
        } catch (error) {
            if (error instanceof ServiceError) return false
            throw error
        }
    })
}

export function validateBusinessRules(schema: DatasourceSchema, preferences: DatasourcePreferences, engine: DatasourceEngine) {
    const rules = preferences.semantics ?? []
    validateRules(schema, rules)
    // Revoking access must remain possible even when that invalidates a previously confirmed metric.
    const previous = new Map(schema.preferences.semantics?.map(rule => [rule.id, rule]))
    const changed = rules.filter(r => r.metric && r.status === "confirmed" && !isDeepStrictEqual(r, previous.get(r.id)))
    if (changed.length && availableMetrics(schema, { ...preferences, semantics: changed }, engine).length !== changed.length) {
        throw new ServiceError("invalid_input", "请检查指标字段、聚合方式、时间字段和固定条件，确保相关字段均有访问及 AI 权限。")
    }
}

function checkedMetric(query: WorkspaceQuery, definitions: BusinessRule[], controls?: readonly { field: string }[], periodField?: string) {
    const rule = definitions.find(item => item.id === query.metricId)
    if (!rule?.metric) unavailable()
    const daily = !!query.timeBucket
    if (daily && !rule.metric.timeField) unavailable()
    const expected = buildMetricQuery(rule, query.datasourceId, query.id, daily)
    const filters = rule.metric.filters
    if (periodField && (rule.metric.timeField !== periodField || filters.some(f => f.field === periodField))) unavailable()
    if (query.table !== expected.table || query.api || query.sql || query.lookup || query.distinct ||
        !isDeepStrictEqual(expected.aggregates, query.aggregates) || !isDeepStrictEqual(expected.fields, query.fields) ||
        !isDeepStrictEqual(expected.timeBucket, query.timeBucket) || !isDeepStrictEqual(expected.groupBy, query.groupBy) ||
        [...query.filters, ...controls ?? []].some(f => filters.some(fixed => fixed.field === f.field)) ||
        query.filters.length + filters.length > WORKSPACE_QUERY_FILTER_LIMIT) {
        throw new ServiceError("invalid_input", "查询与已确认的指标口径不一致，请保留指标聚合、分组及固定条件。", "workspace_metric_mismatch")
    }
    return filters
}

export function metricBinding(schema: SchemaRead, preferences: DatasourcePreferences, engine: DatasourceEngine) {
    let definitions: BusinessRule[] | undefined
    return (query: WorkspaceQuery, controls?: readonly { field: string }[], periodField?: string) => {
        definitions ??= availableMetrics(schema, preferences, engine)
        return checkedMetric(query, definitions, controls, periodField).length
    }
}

/** Only the compiler receives an expanded query. Keep the document, preview and model views unchanged. */
export function expandMetric(query: WorkspaceQuery, schema: SchemaRead, preferences: DatasourcePreferences,
    engine: DatasourceEngine, owner?: WorkspaceQuery): WorkspaceQuery {
    if (!query.metricId && !owner) return query
    if (owner && (owner.datasourceId !== query.datasourceId || owner.table !== query.table || query.sql || query.api)) unavailable()
    const definitions = availableMetrics(schema, preferences, engine)
    const filters = query.metricId ? checkedMetric(query, definitions) : []
    const inherited = owner ? checkedMetric(owner, definitions) : []
    if (filters.length + inherited.length + query.filters.length > WORKSPACE_QUERY_FILTER_LIMIT) unavailable()
    const { metricId: _bound, ...structured } = query
    return { ...structured, filters: [...filters, ...inherited, ...query.filters] }
}
