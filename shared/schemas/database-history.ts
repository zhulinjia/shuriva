import { z } from "zod"
import { databaseOperation, databaseStatusSchema } from "./database.js"

export const DATABASE_HISTORY_LIMIT = 50
export const databaseHistoryQuerySchema = z.strictObject({})
export const databaseHistorySchema = z.array(databaseStatusSchema.extend({
    operation: databaseOperation,
    kind: z.enum(["form", "sql"]),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
})).max(DATABASE_HISTORY_LIMIT)
export type DatabaseHistory = z.infer<typeof databaseHistorySchema>
