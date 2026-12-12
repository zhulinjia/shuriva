import { z } from "zod"
import { querySchema, workspaceDocumentSchema, workspaceRuntimeParamsSchema } from "./workspace.js"

const revision = z.number().int().positive()
const componentRequest = z.strictObject({
    componentId: z.string().min(1).max(255),
    params: workspaceRuntimeParamsSchema.optional(),
})

export const deleteWorkspaceSchema = z.strictObject({ revision })
export const updateWorkspaceSchema = z.strictObject({ revision, document: workspaceDocumentSchema })
export const queryWorkspaceSchema = componentRequest.extend({ revision })
export const previewWorkspaceSchema = z.union([querySchema, componentRequest.extend({ document: workspaceDocumentSchema })])

export type UpdateWorkspaceRequest = z.input<typeof updateWorkspaceSchema>
export type QueryWorkspaceRequest = z.input<typeof queryWorkspaceSchema>
export type PreviewWorkspaceRequest = z.input<typeof previewWorkspaceSchema>
export type ParsedWorkspacePreview = z.output<typeof previewWorkspaceSchema>
