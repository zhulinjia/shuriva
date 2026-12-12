import type { WorkspaceToolRuntime } from "./tools/types.js"

export const WORKSPACE_GENERATION_TIMEOUT_MS = 45_000

export type WorkspaceModelOptions = {
    signal: AbortSignal
    countEdit: boolean
    toolRuntime?: WorkspaceToolRuntime
    /** Recheck source scope before each outbound request, including tool continuations. */
    beforeSend: () => void
}

export type WorkspaceModel = {
    modelId?: string
    supportsTools: boolean
    request(context: unknown, options: WorkspaceModelOptions): Promise<unknown>
}
