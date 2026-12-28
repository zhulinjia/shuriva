import type { ToolSet } from "ai"
import type { RequestSizes, TokenUsage } from "../../shared/schemas/assistant-trace.js"

export type WorkspaceModelOptions = {
    signal: AbortSignal
    tools: ToolSet
    /** Transport may deliver parallel calls. The turn checks every item before execution. */
    allowBatch?: boolean
    allowFinish?: boolean
    declareDelivery?: boolean
    /** A verified follow-up may inspect metadata before choosing a delivery goal. */
    deferReadDelivery?: boolean
    /** Only tools removed from the current step by its committed delivery goal. */
    excludedByGoal?: ReadonlySet<string>
    systemPrompt?: string
    finishMode?: "normal" | "summary" | "explanation"
    maxOutputTokens?: number
    /** Only after policy authorization, immediately before the outbound HTTP call. */
    onDispatch?(bytes: number, sizes?: RequestSizes): void
    onTokens?(usage: TokenUsage): void
    /** Inspect only the attempted operation when an adapter rejects the envelope before dispatch. */
    onRejectedSubmission?(raw: unknown): void
    /** Check live permissions and reserve the serialized body immediately before the single fetch. */
    beforeSend(bytes: number): void
}

export type WorkspaceModel = {
    readonly modelId?: string
    /** Optional editor and structured helper transport. The same turn can submit directly. */
    planEdit?(context: unknown, options: WorkspaceModelOptions): Promise<unknown>
    request(context: unknown, options: WorkspaceModelOptions): Promise<unknown>
}
