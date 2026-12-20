import type { DatasourcePreferences, DatasourceSchema, SchemaRead } from "../../shared/schemas/datasource-metadata.js"
import { hasAccessPolicy } from "../../shared/schemas/source-access.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { ChartQueryParams } from "../../shared/schemas/workspace-query.js"
import type { Period } from "../../shared/schemas/time-range.js"
import type { TableQueryParams } from "../../shared/schemas/table-query.js"
import { effectiveAccess } from "./access-policy.js"
import type {
    ChartLinkConstraint, Datasource, ExportRead, ParentConstraint, QueryExecutionOptions, QueryResultMode, RowIdentity,
} from "./contracts.js"
import { compileQuery, getQueryRelations } from "./query.js"
import { expandMetric } from "./business-metric.js"

type PreparedSchema = Pick<DatasourceSchema, "tables" | "warnings" | "fileRevision"> & {
    preferences: Pick<DatasourcePreferences, "revision" | "relations">
}

export type ReadOptions = QueryExecutionOptions & ExportRead & {
    prepared?: { id: string; schema: PreparedSchema }
    rowIdentity?: RowIdentity
    parent?: ParentConstraint
    table?: TableQueryParams
    chart?: ChartQueryParams
    period?: Period
    evaluatedAt?: number
    link?: ChartLinkConstraint
    metricOwner?: WorkspaceQuery
}

// Executing a query and inspecting its SQL must compile the same authorized projection.
export function compileRead(
    source: Datasource,
    query: WorkspaceQuery,
    schema: SchemaRead,
    preferences: DatasourcePreferences,
    resultMode: QueryResultMode,
    options: ReadOptions,
    inspect?: (visible: boolean) => void,
) {
    const { tables } = schema
    const expanded = expandMetric(query, schema, preferences, source.engine, options.metricOwner)
    const link = options.link && { ...options.link, query: expandMetric(options.link.query, schema, preferences, source.engine) }
    const needsRelations = query.sql || query.lookup || options.parent
    const relations = needsRelations
        ? getQueryRelations(tables, preferences.relations, source.engine, source.id)
        : []
    const access = effectiveAccess(preferences.access, tables, source.engine)
    const visibleTables = hasAccessPolicy(access) ? tables.filter(t =>
        t.kind === "table" || (t.kind === "view" && access.tables.some(rule => rule.name === t.name && rule.read === true))) : tables
    return compileQuery(source, expanded, visibleTables, resultMode, relations, { ...options, link, access, inspect })
}
