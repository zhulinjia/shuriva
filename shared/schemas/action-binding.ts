import { z } from "zod"
import { uuidSchema } from "./identifiers.js"

const actionId = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/)
const name = z.string().min(1).max(255)
const bindingFingerprint = z.string().regex(/^[0-9a-f]{64}$/)
const row = z.strictObject({
    id: actionId, version: z.literal(1),
    trigger: z.strictObject({ componentId: name, event: z.literal("rowSubmit") }),
})
const page = row.extend({
    operation: z.literal("file.export"),
    trigger: row.shape.trigger.extend({ event: z.literal("pageSubmit") }),
})
const note = row.extend({ operation: z.literal("support.note.update") })
const refund = row.extend({ operation: z.literal("refund.request") })
const rowBinding = { keyField: name, bindingFingerprint }

// Only the server adds the verified primary key and policy fingerprint.
export const actionReferenceSchema = z.discriminatedUnion("operation", [note, page, refund])
export const actionBindingSchema = z.discriminatedUnion("operation", [
    note.extend(rowBinding), page.extend({ bindingFingerprint }), refund.extend(rowBinding),
])
export const actionParamsSchema = z.strictObject({ id: uuidSchema, actionId })
export const executionParamsSchema = z.strictObject({ executionId: uuidSchema })
export type ActionReference = z.infer<typeof actionReferenceSchema>
export type ActionBinding = z.infer<typeof actionBindingSchema>
export type WorkflowBinding = Exclude<ActionBinding, { operation: "support.note.update" }>
