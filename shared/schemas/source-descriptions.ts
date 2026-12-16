import { z } from "zod"

const cursor = z.string().regex(/^[a-f0-9]{64}$/)
const descriptionTableSchema = z.strictObject({
    name: z.string().min(1).max(255),
    revision: z.number().int().nonnegative(),
    fileRevision: z.number().int().positive().optional(),
})
export type DescriptionTable = z.infer<typeof descriptionTableSchema>
export const descriptionBatchRequestSchema = z.strictObject({ cursor: cursor.optional(), table: descriptionTableSchema.optional() })
export type DescriptionBatchRequest = z.infer<typeof descriptionBatchRequestSchema>
export const descriptionBatchResultSchema = z.strictObject({
    tables: z.number().int().nonnegative(),
    fields: z.number().int().nonnegative(),
    remaining: z.number().int().nonnegative(),
    cursor: cursor.optional(),
    partialSchema: z.boolean(),
}).refine(result => result.remaining ? !!result.cursor && result.tables + result.fields > 0 : !result.cursor)

export type DescriptionBatchResult = z.infer<typeof descriptionBatchResultSchema>
