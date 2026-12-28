import { z } from "zod"

const cursor = z.string().regex(/^(?:0|[1-9]\d{0,4}):[a-f0-9]{64}$/)
const descriptionTableSchema = z.strictObject({
    name: z.string().min(1).max(255),
    revision: z.number().int().nonnegative(),
    fileRevision: z.number().int().positive().optional(),
})
export type DescriptionTable = z.infer<typeof descriptionTableSchema>
export const descriptionBatchRequestSchema = z.strictObject({
    cursor: cursor.optional(),
    table: descriptionTableSchema.optional(),
    reanalyze: z.boolean().optional(),
    dictionaries: z.literal(true).optional(),
}).refine(request => !request.dictionaries || !!request.cursor)
export type DescriptionBatchRequest = z.infer<typeof descriptionBatchRequestSchema>
export const descriptionBatchResultSchema = z.strictObject({
    tables: z.number().int().nonnegative(),
    fields: z.number().int().nonnegative(),
    analyzed: z.number().int().nonnegative(),
    sensitive: z.number().int().nonnegative(),
    uncertain: z.number().int().nonnegative(),
    autoEnabled: z.number().int().nonnegative(),
    remaining: z.number().int().nonnegative(),
    cursor: cursor.optional(),
    dictionaryCursor: cursor.optional(),
    dictionaries: z.strictObject({
        generated: z.int().nonnegative(),
        skipped: z.int().nonnegative(),
    }).optional(),
    partialSchema: z.boolean(),
}).refine(result => result.sensitive + result.uncertain + result.autoEnabled <= result.analyzed)
    .refine(result => !!result.remaining === !!result.cursor)
    .refine(result => !result.dictionaryCursor || (!result.cursor && !result.dictionaries))
    .refine(result => {
        const count = result.tables + result.fields + result.analyzed
        return result.dictionaries ? count === 0 && result.dictionaries.generated + result.dictionaries.skipped > 0
            : !result.remaining || count > 0
    })

export type DescriptionBatchResult = z.infer<typeof descriptionBatchResultSchema>
