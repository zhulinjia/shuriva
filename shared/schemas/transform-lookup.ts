import { z } from "zod"
import { dictionaryLimits } from "../dictionary-limits.js"
import { tableTones } from "./workspace-blocks/table-format.js"

export const transformLookupSchema = z.array(z.strictObject({
    value: z.union([z.string().max(dictionaryLimits.valueLength), z.boolean(), z.int()]),
    label: z.string().min(1).max(120), color: z.enum(tableTones).optional(),
})).max(dictionaryLimits.capacity)
export type TransformLookup = z.infer<typeof transformLookupSchema>
