import type { ToolSet } from "ai"
import type { RequestSizes, TokenUsage } from "../../shared/schemas/assistant-trace.js"

export type WorkspaceModelOptions = {
    signal: AbortSignal
    tools: ToolSet
    /** Transport may deliver parallel calls. The turn checks every item before execution. */
    allowBatch?: boolean
    allowStage?: boolean
    allowFinish?: boolean
    /** The original turn may allow progress even when a summary has no callable tools. */
    allowProgress?: boolean
    /** Only tools removed from the current step by its committed delivery goal. */
    excludedByGoal?: ReadonlySet<string>
    systemPrompt?: string
    finishMode?: "normal" | "summary" | "explanation"
    maxOutputTokens?: number
    /** Only after policy authorization, immediately before the outbound HTTP call. */
    onDispatch?(bytes: number, sizes?: RequestSizes): void
    /** Only the final application messages and published SDK tool definitions, never HTTP options. */
    onPresentation?(view: { protocol: string; system: string; prompt: string; tools: unknown }): void
    onTokens?(usage: TokenUsage): void
    /** Inspect only the attempted operation when an adapter rejects the envelope before dispatch. */
    onRejectedSubmission?(raw: unknown): void
    /** Check live permissions and reserve the serialized body immediately before the single fetch. */
    beforeSend(bytes: number): void
}

export type WorkspaceModel = {
    readonly modelId?: string
    /** Optional editor and structured helper transport. The same turn can submit directly. */
    request(context: unknown, options: WorkspaceModelOptions): Promise<unknown>
}
