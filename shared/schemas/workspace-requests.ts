import { displayRuleId } from "./workspace-blocks/display-plan.js"
import { z } from "zod"
import { taskReceiptSchema } from "./workspace-memory.js"
import { uuidSchema } from "./identifiers.js"
import { transformLimits } from "./browser-transform.js"
import { transformReadSchema } from "./transform-access.js"
import { transformChangeSchema } from "./transform-edit.js"
import { workspaceDocumentSchema, workspaceRuntimeParamsSchema } from "./workspace.js"

const revision = z.number().int().positive()
const componentRequest = z.strictObject({
    componentId: z.string().min(1).max(255),
    params: workspaceRuntimeParamsSchema.optional(),
})

export const listWorkspacesSchema = z.strictObject({})
export const deleteWorkspaceSchema = z.strictObject({ revision })
const transformChanges = z.array(transformChangeSchema).min(1).max(transformLimits.sources)
    .refine((items) => items.length === 1 || items.every((item) => item.action === "remove"))
export const createWorkspaceSchema = z.union([
    workspaceDocumentSchema,
    z.strictObject({ document: workspaceDocumentSchema, initialDocument: workspaceDocumentSchema }),
    z.strictObject({ document: workspaceDocumentSchema, initialDocument: workspaceDocumentSchema.optional(), taskReceipt: taskReceiptSchema }),
    z.strictObject({ document: workspaceDocumentSchema, initialDocument: workspaceDocumentSchema.optional(),
        transformChanges: transformChanges.refine((items) => items[0]?.action === "apply") }),
])
const historyDirection = z.enum(["undo", "redo"])
const targetRevision = z.number().int().nonnegative()
export const versionPreviewRequestSchema = z.strictObject({ revision, targetRevision })
export const versionQueryRequestSchema = componentRequest.extend({ revision, targetRevision })
export type VersionPreviewRequest = z.infer<typeof versionPreviewRequestSchema>
export type VersionQueryRequest = z.infer<typeof versionQueryRequestSchema>
const historyInput = {
    revision, confirmBindings: z.literal(true).optional(),
    transformMode: z.enum(["pause", "enable"]).optional(),
    transformLeases: z.array(transformReadSchema).max(transformLimits.sources).optional(),
}
export const workspaceHistoryRequestSchema = z.discriminatedUnion("history", [
    z.strictObject({ ...historyInput, history: historyDirection }),
    z.strictObject({ ...historyInput, history: z.literal("restore"), targetRevision }),
]).refine((input) => input.transformMode === "enable" || input.transformLeases === undefined)
export const displayChangesSchema = z.strictObject({
    version: z.literal(1),
    columns: z.array(z.strictObject({
        componentId: z.string().min(1).max(255), field: z.string().min(1).max(255),
        priorIds: z.array(displayRuleId).max(8), nextIds: z.array(displayRuleId).max(8),
    })).max(1024),
})
export type DisplayChanges = z.infer<typeof displayChangesSchema>
export const updateWorkspaceSchema = z.union([
    z.strictObject({ revision, document: workspaceDocumentSchema, displayChanges: displayChangesSchema.optional(),
        transformChanges: transformChanges.optional(), taskReceipt: taskReceiptSchema.optional() })
        .refine(input => !input.taskReceipt || !input.transformChanges),
    workspaceHistoryRequestSchema,
])
export const queryWorkspaceSchema = componentRequest.extend({ revision })
export const previewWorkspaceSchema = componentRequest.extend({
    document: workspaceDocumentSchema,
    baseline: z.strictObject({ id: uuidSchema, revision }).optional(),
})

const mode = z.enum(["rows", "page", "total"])
// Historical layouts intentionally omit private queries and predicates.
export const queryDetailsRequestSchema = z.discriminatedUnion("kind", [
    queryWorkspaceSchema.extend({ kind: z.literal("saved"), id: uuidSchema, mode }),
    previewWorkspaceSchema.extend({ kind: z.literal("draft"), mode }),
])
export type QueryDetailsRequest = z.infer<typeof queryDetailsRequestSchema>

export type CreateWorkspaceRequest = z.input<typeof createWorkspaceSchema>
export type WorkspaceHistoryRequest = z.infer<typeof workspaceHistoryRequestSchema>
export type HistoryDirection = z.infer<typeof historyDirection>
export type HistoryAction = WorkspaceHistoryRequest["history"]
export type UpdateWorkspaceRequest = z.input<typeof updateWorkspaceSchema>
export type QueryWorkspaceRequest = z.input<typeof queryWorkspaceSchema>
export type PreviewWorkspaceRequest = z.input<typeof previewWorkspaceSchema>
export type ParsedWorkspacePreview = z.output<typeof previewWorkspaceSchema>
