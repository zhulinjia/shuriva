import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { queryDetailsSchema, type QueryDetails } from "../../shared/schemas/workspace-results.js"
import type { CompiledQuery, QueryResultMode } from "./contracts.js"
import type { DatasourceService } from "./service.js"

type Options = NonNullable<Parameters<DatasourceService["execute"]>[2]>

// Bindings may come from selected rows, saved literals or user input. Never return their values.
export function describeCompiledQuery(engine: DatasourceEngine, query: WorkspaceQuery, mode: QueryResultMode,
    options: Options, compiled: CompiledQuery, visible: boolean) {
    const table = options.table
    const page = mode === "rows" ? {
        limit: table?.pageSize ?? query.limit, offset: query.offset, extraRow: !!options.pageInfo,
    } : undefined
    const features: QueryDetails["features"] = []
    if (query.sql) features.push("custom")
    if (query.annotations?.measures?.length || query.annotations?.dimensions?.length) features.push("group")
    if (query.annotations?.unique) features.push("distinct")
    if (query.filters.length || table?.search || table?.where || options.chart?.range || options.period) features.push("filters")
    if (page && (query.orderBy || table?.sorts?.length)) features.push("sort")
    if (options.link) features.push("link")
    if (options.parent) features.push("related")
    if (options.rowIdentity) features.push("selection")
    return queryDetailsSchema.parse({
        datasourceId: query.datasourceId, engine, table: query.table, mode, page,
        sql: visible ? compiled.sql : null, features: visible ? features : [],
        parameters: visible ? compiled.parameters.map(value => ({ type: value === null ? "null" : typeof value })) : [],
    })
}
