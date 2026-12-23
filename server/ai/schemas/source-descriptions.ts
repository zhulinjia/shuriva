import { z } from "zod"

export const DESCRIPTION_BATCH_SIZE = 40
export const generatedDescriptionsSchema = z.strictObject({
    descriptions: z.array(z.strictObject({
        index: z.number().int().min(1).max(DESCRIPTION_BATCH_SIZE),
        text: z.string().trim().min(1).max(160).regex(/^[^\p{Cc}]+$/u),
    })).min(1).max(DESCRIPTION_BATCH_SIZE),
})

export type DescriptionTarget = { index: number; table: string; field?: string; type?: string }
export type DescriptionCorrection = {
    code: "invalid_response" | "invalid_indices"
    path: "descriptions" | "descriptions.index" | "descriptions.text"
    reason: string
    missing?: number[]
    duplicate?: number[]
}
export type DescriptionGenerator = (
    targets: DescriptionTarget[], signal: AbortSignal, beforeSend: (bytes: number) => void,
    correction?: DescriptionCorrection,
) => Promise<unknown>
