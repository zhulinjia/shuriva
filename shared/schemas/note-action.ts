import { z } from "zod"
import { noteOperation } from "../action-operations.js"
import type { ActionBinding, ActionReference } from "./action-binding.js"
import { uuidSchema } from "./identifiers.js"

const name = z.string().min(1).max(255)
const confirmation = z.string().regex(/^[0-9a-f]{64}$/)
const key = z.int32()

export const notePrepareSchema = z.strictObject({
    revision: z.int().positive(), key, idempotencyKey: uuidSchema,
    note: z.string().min(1).max(500).refine((value) => !!value.trim() && !/[\0\p{Surrogate}]/u.test(value)),
})
export const noteExecuteSchema = notePrepareSchema.extend({ confirmation })
export const notePreviewSchema = z.strictObject({
    executionId: uuidSchema, confirmation, expiresAt: z.int().positive(), affected: z.literal(1),
    actionName: z.literal(noteOperation.label), sourceId: uuidSchema, sourceName: name, table: name, keyField: name, key, field: name,
    before: z.string().max(4000).nullable(), after: notePrepareSchema.shape.note,
})
export const actionStatusSchema = z.strictObject({
    executionId: uuidSchema,
    state: z.enum(["prepared", "dispatching", "succeeded", "failed", "unknown", "cancelled", "expired"]),
})
export type NoteBinding = Extract<ActionBinding, { operation: typeof noteOperation.id }>
export type NoteReference = Extract<ActionReference, { operation: typeof noteOperation.id }>
export type NotePrepare = z.infer<typeof notePrepareSchema>
export type NoteExecute = z.infer<typeof noteExecuteSchema>
export type NotePreview = z.infer<typeof notePreviewSchema>
export type ActionStatus = z.infer<typeof actionStatusSchema>
