import type { WorkspaceQueryRow as QueryRow } from "../../shared/schemas/workspace-results.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { DatasourceInput } from "../../shared/schemas/datasource.js"
import type { DatasourceTable, SchemaRead } from "../../shared/schemas/datasource-metadata.js"

// Managed file sources can only be created by the import service.
export type Datasource = (DatasourceInput | { name: string; engine: "file"; config: Record<string, never> }) & { id: string }
export type TableInfo = DatasourceTable
export type QueryParameter = string | number | boolean | null
export type CompiledQuery = { sql: string; parameters: QueryParameter[] }
export type QueryResultMode = "rows" | "count"
export type RowIdentity = { field: string; value: string | number }
/** Built by the workspace runtime, never part of an incoming query document. */
export type ParentConstraint = {
    query: WorkspaceQuery
    key: string | number
    relationId: string
    mappingFingerprint: string
}
export type { QueryRow }

export type QueryExecutionOptions = { signal?: AbortSignal; pageInfo?: boolean }

export type DatasourceAccess = {
    describe(source: Datasource, detailed?: boolean, signal?: AbortSignal): Promise<SchemaRead>
    execute(source: Datasource, query: CompiledQuery, signal?: AbortSignal): Promise<QueryRow[]>
    release(id: string): Promise<void>
    close(): Promise<void>
}

export type WorkspaceReferences = {
    usesDatasource(id: string): boolean
    lookupAliases(id: string): { tableName: string; alias: string }[]
}
