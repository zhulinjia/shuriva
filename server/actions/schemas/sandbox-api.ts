import { z } from "zod"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"

export const refundCommandSchema = z.strictObject({
    executionId: uuidSchema,
    resourceId: uuidSchema,
    key: z.int().positive(),
    digest: z.string().regex(/^[0-9a-fA-F]{64}$/),
})

export const refundReceiptSchema = refundCommandSchema.extend({
    serviceId: uuidSchema,
    status: z.enum(["accepted", "rejected"]),
})

export type RefundCommand = z.infer<typeof refundCommandSchema>
