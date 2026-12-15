import { z } from "zod"
import { identifier } from "./table-query.js"
import { transformDigestSchema, transformSourceSchema, transformSpecSchema } from "./browser-transform.js"

// Private editor payload. Neither a component nor a normal workspace proposal can carry this.
export const transformCandidateSchema = z.strictObject({
    componentId: identifier, spec: transformSpecSchema, source: transformSourceSchema,
})
export type TransformCandidate = z.infer<typeof transformCandidateSchema>

export const transformKeySchema = z.strictObject({
    componentId: identifier, target: identifier, digest: transformDigestSchema,
})
export const transformChangeSchema = z.discriminatedUnion("action", [
    transformCandidateSchema.extend({
        action: z.literal("apply"), priorDigest: transformDigestSchema.nullable(),
        trial: z.string().min(1).max(512), confirmed: z.literal(true),
    }),
    transformKeySchema.extend({ action: z.literal("remove") }),
])
export type TransformChange = z.infer<typeof transformChangeSchema>
