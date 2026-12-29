import { chartTimeUnits } from "../time-grain.js"
import { z } from "zod"
import { uuidSchema } from "./identifiers.js"
import { workspaceLimits } from "../workspace-limits.js"
import { identifier, WORKSPACE_QUERY_FILTER_LIMIT, WORKSPACE_QUERY_ROW_LIMIT } from "./table-query.js"
import { workspaceDocumentSchema } from "./workspace.js"
import { workspaceQueryResultSchema } from "./workspace-results.js"

export const WORKSPACE_HISTORY_LIMIT = 20
const changes = z.array(z.string().max(240)).max(40)
const version = z.strictObject({
    revision: z.number().int().nonnegative(),
    updatedAt: z.string().optional(),
    title: z.string().max(240),
    operation: z.enum(["edit", "undo", "redo", "restore"]).optional(),
    restoredFrom: z.number().int().nonnegative().optional(),
    changes,
    restoreChanges: changes,
    available: z.boolean(),
    identical: z.boolean(),
})

export const workspaceVersionsSchema = z.strictObject({
    revision: z.number().int().positive(),
    versions: z.array(version).min(1).max(WORKSPACE_HISTORY_LIMIT + 1),
})
export type WorkspaceVersions = z.infer<typeof workspaceVersionsSchema>
export type WorkspaceVersion = z.infer<typeof version>

export const VERSION_READ_HEADER = "x-shuriva-version-read"
export const versionPreviewSchema = z.strictObject({
    document: workspaceDocumentSchema,
    hasDefaults: z.boolean(),
    filterCounts: z.array(z.strictObject({ id: z.string().min(1).max(255), count: z.int().min(0).max(WORKSPACE_QUERY_FILTER_LIMIT) })).max(workspaceLimits.queries),
})

const versionRead = z.strictObject({
    readId: uuidSchema,
    revision: z.int().positive(),
    targetRevision: z.int().nonnegative(),
    componentId: identifier,
})
export const versionQueryResultSchema = z.strictObject({
    rows: workspaceQueryResultSchema.shape.rows.refine((rows) => rows.length <= WORKSPACE_QUERY_ROW_LIMIT),
    transformRead: workspaceQueryResultSchema.shape.transformRead,
    defaultHidden: workspaceQueryResultSchema.shape.defaultHidden,
    disabledFields: workspaceQueryResultSchema.shape.disabledFields,
    grain: z.enum(chartTimeUnits).optional(),
    versionDisplay: versionRead,
})
export const versionQueryPageSchema = versionQueryResultSchema.safeExtend({ hasMore: z.boolean() })

// Require a complete response to this exact request before releasing any rows to the renderer.
export function matchesVersionRead(
    read: z.infer<typeof versionRead>,
    expected: z.infer<typeof versionRead>,
) {
    return read.readId === expected.readId && read.componentId === expected.componentId
        && read.revision === expected.revision && read.targetRevision === expected.targetRevision
}
