import { z } from "zod"
import { uuidSchema } from "./identifiers.js"
import { querySchema, workspaceDocumentSchema, workspaceRuntimeParamsSchema } from "./workspace.js"

const revision = z.number().int().positive()
const componentRequest = z.strictObject({
    componentId: z.string().min(1).max(255),
    params: workspaceRuntimeParamsSchema.optional(),
})

export const deleteWorkspaceSchema = z.strictObject({ revision })
export const createWorkspaceSchema = z.union([
    workspaceDocumentSchema,
    z.strictObject({ document: workspaceDocumentSchema, initialDocument: workspaceDocumentSchema }),
])
const historyDirection = z.enum(["undo", "redo"])
const targetRevision = z.number().int().nonnegative()
export const versionPreviewRequestSchema = z.strictObject({ revision, targetRevision })
export const versionQueryRequestSchema = componentRequest.extend({ revision, targetRevision })
export type VersionPreviewRequest = z.infer<typeof versionPreviewRequestSchema>
export type VersionQueryRequest = z.infer<typeof versionQueryRequestSchema>
const historyInput = { revision, confirmBindings: z.literal(true).optional() }
export const workspaceHistoryRequestSchema = z.discriminatedUnion("history", [
    z.strictObject({ ...historyInput, history: historyDirection }),
    z.strictObject({ ...historyInput, history: z.literal("restore"), targetRevision }),
])
export const updateWorkspaceSchema = z.union([
    z.strictObject({ revision, document: workspaceDocumentSchema }),
    workspaceHistoryRequestSchema,
])
export const queryWorkspaceSchema = componentRequest.extend({ revision })
export const previewWorkspaceSchema = z.union([
    querySchema,
    componentRequest.extend({
        document: workspaceDocumentSchema,
        baseline: z.strictObject({ id: uuidSchema, revision }).optional(),
    }),
])

export type CreateWorkspaceRequest = z.input<typeof createWorkspaceSchema>
export type WorkspaceHistoryRequest = z.infer<typeof workspaceHistoryRequestSchema>
export type HistoryDirection = z.infer<typeof historyDirection>
export type HistoryAction = WorkspaceHistoryRequest["history"]
export type UpdateWorkspaceRequest = z.input<typeof updateWorkspaceSchema>
export type QueryWorkspaceRequest = z.input<typeof queryWorkspaceSchema>
export type PreviewWorkspaceRequest = z.input<typeof previewWorkspaceSchema>
export type ParsedWorkspacePreview = z.output<typeof previewWorkspaceSchema>
