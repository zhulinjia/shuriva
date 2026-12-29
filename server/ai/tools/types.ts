import type { ReadAction } from "../../actions/read-catalog.js"
import type { ApiActionDefinition } from "../../../shared/schemas/api-action.js"
import type { Tool } from "ai"
import type { ToolContract } from "./declarations.js"
import type { EditPlan } from "../../workspaces/editing/schemas/edit-plan.js"
import type { z } from "zod"
import type { DatasourceEngine } from "../../../shared/schemas/datasource.js"
import type { DatasourceColumn, DatasourceTable } from "../../../shared/schemas/datasource-metadata.js"
import type { buildAiMetadata } from "../../datasources/ai-metadata.js"
import type { ToolResultDetail } from "../../../shared/schemas/assistant-activity.js"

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

export type ToolEvidence = "apiAction" | `contract:${string}`

export type ToolStep = {
    target: "new" | "edit" | "insert" | "count"
    evidence: ReadonlySet<ToolEvidence>
    editPlan?: EditPlan
    componentOnly: boolean
    partialEdit: boolean
    standaloneOnly: boolean
    append: boolean
    sqlSources: readonly WorkspaceToolSource[]
    apiSources: readonly WorkspaceToolSource[]
    defaults?: { sourceId?: string; tableName?: string }
}

export type WorkspaceToolDefinition<Name extends string, Schema extends z.ZodType, Output> = ToolContract & {
    name: Name
    inputSchema: Schema
    provides?(data: unknown): ToolEvidence | undefined
    /** Resolve the executable input and its optional compact declaration together. */
    forStep?(step: ToolStep): { inputSchema?: z.ZodType; outline?: z.ZodType; description?: string }
    execute(input: z.output<Schema>, context: WorkspaceToolContext): WorkspaceToolResult<Output>
}

export type WorkspaceToolSource = {
    id: string
    engine?: DatasourceEngine
    actions?: readonly ReadAction[]
    tables: readonly Pick<DatasourceTable, "name" | "kind" | "description">[]
}

export type WorkspaceToolDataset = {
    api?: DatasourceTable["api"]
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
    diagnostic?: Pick<import("../validation-feedback.js").Feedback, "code" | "reason" | "constraint"> & {
        stage: "contract" | "analysis" | "prepare" | "binding"
    }
    rule?: import("../../../shared/schemas/assistant-trace.js").DraftRule
    targetBlocked?: true
    options?: { label: string }[]
    code: "invalid_document" | "invalid_filter" | "invalid_binding" | "unconfirmed_query_value"
    path: readonly (string | number)[]
    message: string
}

export type InspectionReference = {
    targetRef: string
    allowSample?: true
    scriptOnly?: true
    allowExtended?: true
    sourceDictionary?: number
    dictionaryReuse?: import("../../../shared/schemas/source-dictionary.js").DictionarySummary["reuse"]
    dictionaryHint?: "recommended" | "classify" | "excluded" | "disabled"
}

export type WorkspaceToolContext = {
    target?: ToolStep["target"]
    componentOnly?: boolean
    workspaceTargets?: Pick<import("../workspace-targets.js").WorkspaceTargets, "page">
    remainingBytes?: number
    standaloneOnly?: boolean
    /** Server-selected destination. The model cannot set or redirect an append target. */
    appendTo?(): import("../../../shared/schemas/workspace.js").WorkspaceDocument | undefined
    selectedSourceId?: string
    apiActions?: readonly (ApiActionDefinition & { datasourceId: string })[]
    recordApiAction?(datasourceId: string, operationId: string, revision: string): void
    sources: readonly WorkspaceToolSource[]
    getDataset(sourceId: string, tableName: string): WorkspaceToolDataset | undefined
    inspectionTarget?(sourceId: string, tableName: string, field: string, preview: boolean): InspectionReference | undefined
    recordAction?(action: ReadAction): void
    recordPage?(id: string, table: string, columns: string[], relations: WorkspaceToolDataset["relations"]): void
    observedColumns?(id: string, table: string): ReadonlySet<string> | undefined
    describeSql?(id: string, sql: string, parameters?: import("../../../shared/schemas/workspace.js").WorkspaceQuery["parameters"]): WorkspaceToolResult<import("./propose-sql.js").SqlDescription>
    describeWorkspace?(queryId?: string, remainingBytes?: number): unknown
    propose?(input: import("../schemas/workspace-tool-input.js").Proposal, staged?: boolean): readonly WorkspaceDraftIssue[]
}

export type WorkspaceToolEvent = ToolResultDetail & {
    tool: string
    code: "ok" | WorkspaceToolError
    elapsedMs: number
}
