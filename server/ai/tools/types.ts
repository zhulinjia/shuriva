import type { ReadAction } from "../../actions/read-catalog.js"
import type { ApiActionDefinition } from "../../../shared/schemas/api-action.js"
import type { Tool } from "ai"
import type { ToolContract } from "./declarations.js"
import type { EditPlan } from "../schemas/edit-plan.js"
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
    | { ok: false; code: WorkspaceToolError; message: string; issues?: readonly WorkspaceDraftIssue[]; validation?: import("../validation-feedback.js").Feedback[] }

export type ToolStep = {
    target: "new" | "edit" | "insert" | "count"
    evidence: ReadonlySet<"workspace" | "dataset" | "apiAction">
    editPlan?: EditPlan
    repairMode?: string
    defaults?: { sourceId?: string; tableName?: string }
}

export type WorkspaceToolDefinition<Name extends string, Schema extends z.ZodType, Output> = ToolContract & {
    name: Name
    inputSchema: Schema
    provides?: "workspace" | "dataset" | "apiAction"
    /** Optional model-facing detail. Execution always parses the original contract. */
    parametersForStep?(step: ToolStep): z.ZodType
    execute(input: z.output<Schema>, context: WorkspaceToolContext): WorkspaceToolResult<Output>
}

export type WorkspaceToolSource = {
    id: string
    actions?: readonly ReadAction[]
    tables: readonly Pick<DatasourceTable, "name" | "kind" | "description">[]
}

export type WorkspaceToolDataset = {
    api?: DatasourceTable["api"]
    businessRules?: DatasourceTable["businessRules"]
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
    /** Bound to the signed choice, never exposed as a model argument. */
    filterApproval?: string
    controlConstraint?: "operator" | "unsupported" | "default" | "uuid" | "enum"
    rule?: import("../../../shared/schemas/assistant-trace.js").DraftRule
    repairable?: true
    /** Server-owned validation text only. Never include it in model repair inputs. */
    parameterIssue?: true
    missingPages?: { sourceId: string; tableName: string; cursor: number }[]
    options?: { label: string }[]
    code: "invalid_document" | "invalid_filter" | "invalid_binding" | "unconfirmed_query_value"
    path: readonly (string | number)[]
    message: string
}

export type WorkspaceToolContext = {
    /** Server-selected destination. The model cannot set or redirect an append target. */
    appendTo?(): import("../../../shared/schemas/workspace.js").WorkspaceDocument | undefined
    task?: import("../workspace-task.js").WorkspaceTask
    selectedSourceId?: string
    visibleQueries?: readonly import("../../../shared/schemas/workspace.js").WorkspaceQuery[]
    apiActions?: readonly (ApiActionDefinition & { datasourceId: string })[]
    recordApiAction?(datasourceId: string, operationId: string, revision: string): void
    sources: readonly WorkspaceToolSource[]
    getDataset(sourceId: string, tableName: string): WorkspaceToolDataset | undefined
    recordAction?(action: ReadAction): void
    recordPage?(id: string, table: string, columns: string[], relations: WorkspaceToolDataset["relations"]): void
    observedColumns?(id: string, table: string): ReadonlySet<string> | undefined
    describeSql?(id: string, sql: string): WorkspaceToolResult<import("./propose-sql.js").SqlDescription>
    describeWorkspace?(): unknown
    propose?(input: import("../schemas/workspace-tool-input.js").Proposal): readonly WorkspaceDraftIssue[]
}

export type WorkspaceToolEvent = {
    tool: string
    code: "ok" | WorkspaceToolError
    elapsedMs: number
}
