import { z } from "zod"
import { apiCapabilitySchema, apiKeySchema, apiReadParamsSchema, apiRevisionSchema, apiScalarSchema, apiValuesSchema } from "./api-source.js"
import { uuidSchema } from "./identifiers.js"

export const apiActionReferenceSchema = z.strictObject({
    id: apiKeySchema, datasourceId: uuidSchema, operationId: apiKeySchema,
})
export const apiActionBindingSchema = apiActionReferenceSchema.extend({ revision: apiRevisionSchema })
export const apiActionDefinitionSchema = z.strictObject({
    operationId: apiKeySchema, revision: apiRevisionSchema,
    name: z.string().min(1).max(120), description: z.string().max(800).optional(),
    inputs: apiCapabilitySchema.shape.inputs, ai: z.boolean(),
})
const location = { workspaceId: uuidSchema, revision: z.int().positive(), actionId: apiKeySchema }
const field = z.string().min(1).max(255).refine(key => !Object.hasOwn(Object.prototype, key) && key !== "prototype")
const recordSource = z.strictObject({ componentId: field, params: apiReadParamsSchema.optional() })
const rowRef = z.string().min(32).max(256)
export const apiRecordRequestSchema = recordSource.extend({ ...location, checkOnly: z.literal(true).optional() })
export const apiRecordsSchema = z.strictObject({
    sourceName: z.string(), fields: z.array(field).max(100),
    types: z.record(field, z.enum(["string", "integer", "number", "boolean"])),
    rows: z.array(z.strictObject({ rowRef, values: z.record(field, apiScalarSchema) })).max(200),
})
export const apiTransferSchema = recordSource.extend({
    rowRef, allowed: z.literal(true),
    mappings: z.array(z.strictObject({ field, input: apiKeySchema })).min(1).max(100)
        .refine(items => new Set(items.map(item => item.input)).size === items.length),
})
export const apiPrepareSchema = z.strictObject({ ...location, inputs: apiValuesSchema, transfer: apiTransferSchema.optional() })
export type ApiRecordRequest = z.infer<typeof apiRecordRequestSchema>
export type ApiRecords = z.infer<typeof apiRecordsSchema>
export type ApiTransfer = z.infer<typeof apiTransferSchema>
const ticket = z.string().min(32).max(128)
export const apiReviewSchema = z.strictObject({
    ticket, expiresAt: z.int().positive(), sourceName: z.string(), operationName: z.string(), method: z.string(),
    target: z.string(), values: apiValuesSchema,
})
export const apiConfirmSchema = apiPrepareSchema.extend({ ticket, confirmed: z.literal(true) })
export const apiCancelSchema = z.strictObject({ ticket })
export const apiCancelledSchema = z.strictObject({ ok: z.literal(true) })
export const apiResolveSchema = z.strictObject({ workspaceId: uuidSchema, id: uuidSchema,
    outcome: z.enum(["succeeded", "failed"]), verified: z.literal(true) })
export const apiReceiptSchema = z.strictObject({
    id: uuidSchema, workspaceId: uuidSchema, actionId: apiKeySchema, operationName: z.string(),
    state: z.enum(["dispatching", "unknown", "accepted", "succeeded", "failed"]),
    createdAt: z.int().positive(), verified: z.boolean().optional(),
})
export const apiHistorySchema = z.array(apiReceiptSchema)
export type ApiActionReference = z.infer<typeof apiActionReferenceSchema>
export type ApiActionBinding = z.infer<typeof apiActionBindingSchema>
export type ApiActionDefinition = z.infer<typeof apiActionDefinitionSchema>
export type ApiPrepare = z.infer<typeof apiPrepareSchema>
export type ApiReview = z.infer<typeof apiReviewSchema>
export type ApiConfirm = z.infer<typeof apiConfirmSchema>
export type ApiCancel = z.infer<typeof apiCancelSchema>
export type ApiResolve = z.infer<typeof apiResolveSchema>
export type ApiReceipt = z.infer<typeof apiReceiptSchema>
