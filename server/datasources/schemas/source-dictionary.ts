import { z } from "zod"
import { dictionaryMappingSchema, sourceDictionarySchema } from "../../../shared/schemas/source-dictionary.js"

// A saved original is private and cannot be submitted through a user or AI update.
export const storedDictionarySchema = sourceDictionarySchema.extend({ generated: z.array(dictionaryMappingSchema).max(100) })
export type StoredDictionary = z.infer<typeof storedDictionarySchema>
