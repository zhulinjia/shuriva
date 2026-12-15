import { z } from "zod"
import { workspaceDocumentSchema } from "./workspace.js"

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

export const versionPreviewSchema = z.strictObject({
    document: workspaceDocumentSchema,
    hasDefaults: z.boolean(),
    filterCounts: z.array(z.strictObject({ id: z.string().min(1).max(255), count: z.int().min(0).max(20) })).max(20),
})
