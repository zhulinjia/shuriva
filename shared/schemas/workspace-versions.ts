import { z } from "zod"
import { displayColumns } from "../display-plan/document.js"
import { uuidSchema } from "./identifiers.js"
import { identifier, WORKSPACE_QUERY_ROW_LIMIT } from "./table-query.js"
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

export const VERSION_DISPLAY_HEADER = "x-shuriva-version-display"
export const VERSION_READ_HEADER = "x-shuriva-version-read"
const displayColumn = z.strictObject({ componentId: identifier, field: identifier })
export type VersionDisplayColumn = z.infer<typeof displayColumn>

export const versionPreviewSchema = z.strictObject({
    document: workspaceDocumentSchema,
    hasDefaults: z.boolean(),
    filterCounts: z.array(z.strictObject({ id: z.string().min(1).max(255), count: z.int().min(0).max(20) })).max(20),
    displayColumns: z.array(displayColumn).max(1024).optional(),
}).refine(({ document, displayColumns: columns }) => {
    if (displayColumns(document).size) return false
    const seen = new Set<string>()
    return (columns ?? []).every(({ componentId, field }) => {
        const key = JSON.stringify([componentId, field])
        if (seen.has(key)) return false
        seen.add(key)
        const table = document.components.find((item) => item.id === componentId)
        return table?.type === "table" && document.queries.some((q) => q.id === table.queryId && q.fields.includes(field))
    })
})

export const versionDisplayPreviewSchema = versionPreviewSchema.refine(({ displayColumns }) => displayColumns !== undefined)

const versionMarks = z.array(z.strictObject({
    field: identifier,
    marks: z.array(z.enum(["inherit", "dash", "custom", "unavailable"])).max(WORKSPACE_QUERY_ROW_LIMIT),
})).max(100).refine((columns) => new Set(columns.map(({ field }) => field)).size === columns.length)
export type VersionDisplay = z.infer<typeof versionMarks>
const versionRead = z.strictObject({
    readId: uuidSchema,
    revision: z.int().positive(),
    targetRevision: z.int().nonnegative(),
    componentId: identifier,
    columns: versionMarks,
})
export const versionQueryResultSchema = z.strictObject({
    rows: workspaceQueryResultSchema.shape.rows.refine((rows) => rows.length <= WORKSPACE_QUERY_ROW_LIMIT),
    transformRead: workspaceQueryResultSchema.shape.transformRead,
    defaultHidden: workspaceQueryResultSchema.shape.defaultHidden,
    disabledFields: workspaceQueryResultSchema.shape.disabledFields,
    versionDisplay: versionRead,
}).refine(({ rows, versionDisplay }) => versionDisplay.columns.every(({ field, marks }) =>
    marks.length === rows.length && rows.every((row, i) => Object.hasOwn(row, field) || marks[i] === "unavailable")))
export const versionQueryPageSchema = versionQueryResultSchema.safeExtend({ hasMore: z.boolean() })

// Require a complete response to this exact request before releasing any rows to the renderer.
export function matchesVersionRead(
    read: z.infer<typeof versionRead>,
    expected: Omit<z.infer<typeof versionRead>, "columns">,
    columns: readonly VersionDisplayColumn[],
) {
    if (read.readId !== expected.readId || read.componentId !== expected.componentId
        || read.revision !== expected.revision || read.targetRevision !== expected.targetRevision) return false
    const fields = new Set(columns.filter((column) => column.componentId === expected.componentId).map(({ field }) => field))
    return read.columns.length === fields.size && read.columns.every(({ field }) => fields.has(field))
}
