import type { ToolSet } from "ai"

export const WORKSPACE_GENERATION_TIMEOUT_MS = 45_000

export type WorkspaceModelOptions = {
    signal: AbortSignal
    tools: ToolSet
    /** Check live permissions and reserve the serialized body immediately before the single fetch. */
    beforeSend(bytes: number): void
}

export type WorkspaceModel = {
    readonly modelId?: string
    request(context: unknown, options: WorkspaceModelOptions): Promise<unknown>
}
