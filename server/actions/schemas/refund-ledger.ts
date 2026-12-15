import { z } from "zod"
import { actionParamsSchema } from "../../../shared/schemas/action-binding.js"
import { refundRequestSchema } from "../../../shared/schemas/workflow.js"

// Contains sensitive page filters. Stored only as an authenticated encrypted envelope.
export const refundRecordSchema = z.strictObject({
    executionId: z.uuid(), serviceId: z.uuid(), sourceId: z.uuid(), resourceId: z.uuid(),
    input: refundRequestSchema, location: actionParamsSchema,
    sessionDigest: z.string(), stamp: z.string(), snapshot: z.string(), expiresAt: z.int().positive(),
})
export type RefundRecord = z.infer<typeof refundRecordSchema>
