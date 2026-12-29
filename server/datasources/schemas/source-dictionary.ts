import { z } from "zod"
import { dictionaryLimits } from "../../../shared/dictionary-limits.js"
import { dictionaryMappingSchema, sourceDictionarySchema } from "../../../shared/schemas/source-dictionary.js"

// A saved original is private and cannot be submitted through a user or AI update.
export const storedDictionarySchema = sourceDictionarySchema.safeExtend({ generated: z.array(dictionaryMappingSchema).max(dictionaryLimits.capacity) })
export type StoredDictionary = z.infer<typeof storedDictionarySchema>
