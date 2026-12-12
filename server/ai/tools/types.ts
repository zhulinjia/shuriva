import type { Tool, ToolSet } from "ai"
import type { z } from "zod"
import type { DatasourceEngine } from "../../../shared/schemas/datasource.js"
import type { DatasourceColumn, DatasourceTable } from "../../../shared/schemas/datasource-metadata.js"
import type { buildAiMetadata } from "../../datasources/ai-metadata.js"

export type ModelOutputContract<Name extends string, Input> = {
    name: Name
    tool: Tool<Input, never> & { description: string; execute?: never }
}

export type WorkspaceToolError =
    | "scope_restricted"
    | "invalid_input"
    | "output_limit"
    | "budget_exhausted"
    | "unavailable"
    | "invalid_draft"

export type WorkspaceToolResult<T> =
    | { ok: true; data: T }
    | { ok: false; code: WorkspaceToolError; message: string; issues?: readonly WorkspaceDraftIssue[] }

export type WorkspaceToolDefinition<Name extends string, Schema extends z.ZodType, Output> = {
    name: Name
    description: string
    inputSchema: Schema
    execute(input: z.output<Schema>, context: WorkspaceToolContext): WorkspaceToolResult<Output>
}

export type WorkspaceToolSource = {
    id: string
    tables: readonly Pick<DatasourceTable, "name" | "kind" | "description">[]
}

export type WorkspaceToolDataset = {
    name: string
    kind?: DatasourceTable["kind"]
    description?: string
    engine: DatasourceEngine
    columns: readonly DatasourceColumn[]
    primaryKey?: readonly string[]
    rowKeyField?: string
    relations: ReturnType<typeof buildAiMetadata>["relations"]
    warnings: readonly string[]
}

export type WorkspaceDraftIssue = {
    code: "invalid_document" | "invalid_filter" | "invalid_binding" | "unconfirmed_filter_value"
    path: readonly (string | number)[]
    message: string
}

export type WorkspaceToolContext = {
    sources: readonly WorkspaceToolSource[]
    getDataset(sourceId: string, tableName: string): WorkspaceToolDataset | undefined
    validate(document: unknown): readonly WorkspaceDraftIssue[]
}

export type WorkspaceToolName = "list_datasets" | "describe_dataset" | "list_workspace_capabilities" | "validate_workspace_draft" | "validate_count_edit"

export type WorkspaceToolEvent = {
    tool: WorkspaceToolName | "unknown_tool"
    code: "ok" | WorkspaceToolError
    elapsedMs: number
}

export type WorkspaceToolRuntime = {
    tools: ToolSet
    exhausted(): boolean
    wasExceeded(): boolean
    reportMalformed(name: string): void
    reportBudgetExceeded(name?: string): void
}
