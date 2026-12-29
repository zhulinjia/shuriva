import { z } from "zod"
import { transformDigestSchema, transformSourceSchema } from "../../../shared/schemas/browser-transform.js"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"
import { transformLookupSchema } from "../../../shared/schemas/transform-lookup.js"

export const sealedTransformSchema = z.strictObject({
    version: z.literal(1), workspaceId: uuidSchema, bindingId: uuidSchema,
    digest: transformDigestSchema, fingerprint: transformDigestSchema, source: transformSourceSchema,
    dictionary: transformLookupSchema.optional(),
})
