import type { Period } from "../../shared/schemas/time-range.js"
import type { WorkspaceQueryRow as QueryRow } from "../../shared/schemas/workspace-results.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { ChartLinkParams } from "../../shared/schemas/workspace-query.js"
import type { DatasourceInput } from "../../shared/schemas/datasource.js"
import type { DatasourceTable, SchemaRead } from "../../shared/schemas/datasource-metadata.js"

// Managed file sources can only be created by the import service.
export type Datasource = (DatasourceInput | { name: string; engine: "file"; config: Record<string, never> }) & { id: string }
// Only a validated, server-owned temporary table can carry a source window.
export const snapshotScan = Symbol("snapshotScan")
export type TableInfo = DatasourceTable & { [snapshotScan]?: { start: number; end: number; ordered: boolean } }
export type QueryParameter = string | number | boolean | null
export type CompiledQuery = {
    calendarZone?: string
    sql: string
    parameters: QueryParameter[]
    resultBudget?: "tableExport"
}
// Only the saved-table export service can request a full read. A JSON request cannot supply this key.
export const allExportFields = Symbol("allExportFields")
export type ExportRead = { [allExportFields]?: readonly string[] }
// A server-only projection narrows a saved read. It keeps the normal page,
// predicates, row budget and stable order; it never requests an export.
export const probeOutput = Symbol("probeOutput")
export type ProbeRead = { [probeOutput]?: string }
export type QueryResultMode = "rows" | "count" | "tableTotal"
export type RowIdentity = { field: string; value: string | number }
/** Built by the workspace runtime, never part of an incoming query document. */
export type ParentConstraint = {
    period?: Period
    query: WorkspaceQuery
    key: string | number
    relationId: string
    mappingFingerprint: string
}
// The workspace layer has already resolved source controls into query predicates.
export type ChartLinkConstraint = { period?: Period; query: WorkspaceQuery; params: Omit<ChartLinkParams, "controls"> }
export type { QueryRow }

export type QueryExecutionOptions = { signal?: AbortSignal; pageInfo?: boolean }

/** A statement description never includes business values or rows. */
export type PreparedRead = { columns: { name: string; type?: string }[]; parameterCount?: number }

export type DatasourceAccess = {
    describe(source: Datasource, detailed?: boolean, signal?: AbortSignal): Promise<SchemaRead>
    prepare?(source: Datasource, query: CompiledQuery, signal?: AbortSignal): Promise<PreparedRead>
    execute(source: Datasource, query: CompiledQuery, signal?: AbortSignal): Promise<QueryRow[]>
    release(id: string): Promise<void>
    close(): Promise<void>
}

export type WorkspaceReferences = {
    usesDatasource(id: string): boolean
}
