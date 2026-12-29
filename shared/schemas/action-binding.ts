import { z } from "zod"
import { exportOperation, noteOperation, refundOperation } from "../action-operations.js"
import { uuidSchema } from "./identifiers.js"

const actionId = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/)
const name = z.string().min(1).max(255)
const bindingFingerprint = z.string().regex(/^[0-9a-f]{64}$/)
function reference<I extends string, V extends number, E extends string>(operation: { id: I; version: V; event: E }) {
    return z.strictObject({
        id: actionId, version: z.literal(operation.version),
        trigger: z.strictObject({ componentId: name, event: z.literal(operation.event) }),
        operation: z.literal(operation.id),
    })
}
const note = reference(noteOperation)
const page = reference(exportOperation)
const refund = reference(refundOperation)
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
export type WorkflowBinding = Exclude<ActionBinding, { operation: typeof noteOperation.id }>
