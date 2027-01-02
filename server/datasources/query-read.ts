import type { DatasourcePreferences, DatasourceSchema, SchemaRead } from "../../shared/schemas/datasource-metadata.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { ChartQueryParams } from "../../shared/schemas/workspace-query.js"
import type { Period } from "../../shared/schemas/time-range.js"
import type { TableQueryParams } from "../../shared/schemas/table-query.js"
import { effectiveAccess } from "./access-policy.js"
import type {
    ChartLinkConstraint, Datasource, ExportRead, ParentConstraint, ProbeRead, QueryExecutionOptions, QueryResultMode, RowIdentity,
} from "./contracts.js"
import { compileQuery, getQueryRelations } from "./query.js"

type PreparedSchema = Pick<DatasourceSchema, "tables" | "warnings" | "fileRevision"> & {
    preferences: Pick<DatasourcePreferences, "revision" | "relations">
}

export type ReadOptions = QueryExecutionOptions & ExportRead & ProbeRead & {
    prepared?: { id: string; schema: PreparedSchema }
    rowIdentity?: RowIdentity
    parent?: ParentConstraint
    table?: TableQueryParams
    chart?: ChartQueryParams
    period?: Period
    evaluatedAt?: number
    link?: ChartLinkConstraint
    scopeOwner?: WorkspaceQuery
    /** Server-resolved reads sharing an API operation with its private detail tables. */
    snapshotQueries?: readonly WorkspaceQuery[]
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
    const relations = getQueryRelations(tables, preferences.relations, source.engine, source.id)
    const access = effectiveAccess(preferences.access, tables)
    return compileQuery(source, query, tables, resultMode, relations, { ...options, access, inspect })
}
