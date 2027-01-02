import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import type { QueryDetails, WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import type { TransformValue } from "@shared/transform-result"

type Component = WorkspaceDocument["components"][number]
type Configs = { [C in Component as C["type"]]: C }
export type BlockType = keyof Configs
export type BlockConfig<T extends BlockType> = Configs[T]

export type TransformDisplay =
    | { state: "ready"; values: readonly (TransformValue | undefined)[]; derived?: ReadonlyMap<string, TransformValue>; deadline: number }
    | { state: "pending" | "paused" | "failed" | "confirmation" }

export type QueryInspection = {
    query?: WorkspaceQuery
    sourceName?: string
    read: (signal: AbortSignal) => Promise<QueryDetails>
    secondary?: { label: string; read?: QueryInspection["read"]; note?: string }
}

export type BlockResult = {
    queryControls?: import("react").ReactNode
    dayRevision?: number
    today?: string
    calendar?: import("@shared/schemas/time-range").CalendarBounds
    grain?: import("@shared/time-grain").ChartTimeUnit
    emptyMessage?: string
    inspection?: QueryInspection
    defaultHidden?: string[]
    defaultSorts?: NonNullable<WorkspaceQuery["orderBy"]>[]
    filterOptions?: import("@shared/schemas/workspace-results").FilterOption[]
    disabledFields?: { filter: string[]; sort: string[] }
    /** A configured target without a ready display must never use its underlying value. */
    transforms?: ReadonlyMap<string, TransformDisplay>
    transformControl?: import("react").ReactNode
    columnScripts?: { componentId: string; fields: string[]; enabled: boolean; open: (field: string) => void }
    transformScope?: string
    rows: WorkspaceQueryRow[]
    history?: boolean
    hasMore: boolean
    status: "loading" | "paused" | "ready" | "error"
    pending: boolean
    refreshing: boolean
    sourceUpdatedAt?: number
    updatedAt?: number
    /** Only an enabled, saved component can schedule reads. Not part of the workspace document. */
    autoRefreshKey?: string
    retainOnFailure?: boolean
    refreshPaused?: boolean
    refresh: (trigger?: "automatic") => void
    failure?: { message: string; guidance?: string; retryable: boolean; transient?: boolean }
}

export type QueryBlockProps<T extends Exclude<BlockType, "placeholder">> = {
    component: BlockConfig<T>
    query: WorkspaceQuery
    source?: string
    result: BlockResult
}
