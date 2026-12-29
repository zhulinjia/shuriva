import { transformExampleSchema } from "./transform-preview.js"
import { z } from "zod"
import { transformDigestSchema, transformLimits, transformSourceSchema } from "./browser-transform.js"
import { transformCandidateSchema, transformKeySchema } from "./transform-edit.js"
import { identifier } from "./table-query.js"
import { uuidSchema } from "./identifiers.js"
import { transformLookupSchema } from "./transform-lookup.js"

export const TRANSFORM_READ_HEADER = "x-shuriva-transform-read"
export const TRANSFORM_TTL_MS = 30_000
export const transformReadSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const proposal = z.strictObject({ candidate: transformCandidateSchema, ref: transformReadSchema, example: transformExampleSchema.optional() })
export const transformProposalSchema = proposal.extend({ additional: z.array(proposal).min(1).optional() })
export const transformRepairRequestSchema = z.strictObject({
    ref: transformReadSchema, code: z.enum(["syntax_invalid", "contract_invalid"]),
})
export const transformCancelRequestSchema = z.strictObject({ ref: transformReadSchema })
export const transformCancelResponseSchema = z.strictObject({ cancelled: z.literal(true) })
export type TransformProposal = z.infer<typeof transformProposalSchema>
export type TransformRepairRequest = z.infer<typeof transformRepairRequestSchema>
export type TransformCancelRequest = z.infer<typeof transformCancelRequestSchema>
const validity = z.strictObject({
    expiresAt: z.int().positive(),
    ttlMs: z.int().positive().max(TRANSFORM_TTL_MS),
    instanceId: z.string().regex(/^[a-f0-9]{64}$/),
})
export const transformTrialRequestSchema = transformCandidateSchema.extend({
    read: transformReadSchema, confirmed: z.literal(true), proposalRef: transformReadSchema.optional(),
})
// Scoped to one authorized read. Never accepted from a script, a model or a write request.
const fields = z.array(identifier).min(1).max(transformLimits.inputs)
    .refine((names) => new Set(names).size === names.length)

export const transformTrialResponseSchema = validity.extend({
    dictionary: transformLookupSchema.optional(),
    fields, trial: transformReadSchema, digest: transformDigestSchema, bindingFingerprint: transformDigestSchema,
})
export const transformRunRequestSchema = transformKeySchema.extend({
    read: transformReadSchema, confirmed: z.literal(true).optional(),
})
export const transformRunResponseSchema = validity.extend({
    dictionary: transformLookupSchema.optional(),
    fields, lease: transformReadSchema, source: transformSourceSchema,
})
export const transformRenewRequestSchema = z.strictObject({
    leases: z.array(transformReadSchema).min(1)
        .refine((leases) => new Set(leases).size === leases.length),
})
export const transformRenewResponseSchema = validity
export const transformPauseRequestSchema = transformKeySchema.extend({ workspaceId: uuidSchema, revision: z.int().positive() })
export const transformPauseResponseSchema = z.strictObject({ paused: z.literal(true) })
export const transformSourceRequestSchema = transformPauseRequestSchema
export const transformSourceResponseSchema = z.strictObject({ source: transformSourceSchema })

export type TransformTrialRequest = z.infer<typeof transformTrialRequestSchema>
export type TransformTrialResponse = z.infer<typeof transformTrialResponseSchema>
export type TransformRunRequest = z.infer<typeof transformRunRequestSchema>
export type TransformRunResponse = z.infer<typeof transformRunResponseSchema>
export type TransformRenewRequest = z.infer<typeof transformRenewRequestSchema>
export type TransformRenewResponse = z.infer<typeof transformRenewResponseSchema>
export type TransformPauseRequest = z.infer<typeof transformPauseRequestSchema>
export type TransformPauseResponse = z.infer<typeof transformPauseResponseSchema>
export type TransformSourceRequest = z.infer<typeof transformSourceRequestSchema>
export type TransformSourceResponse = z.infer<typeof transformSourceResponseSchema>
