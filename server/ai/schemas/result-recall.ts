import { z } from "zod"

export const resultRecallSchema = z.strictObject({
    refs: z.array(z.string().regex(/^r\d{1,10}$/)).min(1).max(8)
        .refine(refs => new Set(refs).size === refs.length),
})
