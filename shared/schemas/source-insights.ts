import { z } from "zod"
import { identifier } from "./table-query.js"

export const profileRequestSchema = z.strictObject({ table: identifier, field: identifier })
export type ProfileRequest = z.infer<typeof profileRequestSchema>
export const PROFILE_LIMIT = 200
const count = z.int().min(0).max(PROFILE_LIMIT)
export const profileResponseSchema = z.strictObject({
    sampled: count, nulls: count, distinct: count, sensitive: z.boolean(),
    candidates: z.array(z.string().max(32)).max(12), min: z.number().optional(), max: z.number().optional(),
})
export type FieldProfile = z.infer<typeof profileResponseSchema>
export const suggestedRelationSchema = z.strictObject({
    fromTable: identifier, toTable: identifier,
    mappings: z.array(z.strictObject({ from: identifier, to: identifier })).length(1),
})
export type SuggestedRelation = z.infer<typeof suggestedRelationSchema>
export const relationCheckSchema = z.strictObject({
    sampled: count, matched: count, unmatched: count, nulls: count,
})
