import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"

type Component = Extract<WorkspaceDocument, { version: 2 }>["components"][number]
type Configs = { [C in Component as C["type"]]: C }
export type BlockType = keyof Configs
export type BlockConfig<T extends BlockType> = Configs[T]

export type BlockResult = {
    rows: WorkspaceQueryRow[]
    hasMore: boolean
    status: "loading" | "paused" | "ready" | "error"
    pending: boolean
    refreshing: boolean
    updatedAt?: number
    refresh: () => void
    failure?: { message: string; retryable: boolean }
}

export type QueryBlockProps<T extends Exclude<BlockType, "placeholder">> = {
    component: BlockConfig<T>
    query: WorkspaceQuery
    source?: string
    result: BlockResult
}
