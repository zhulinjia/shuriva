import { z } from "zod"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"

export const idParamsSchema = z.object({ id: uuidSchema })
export const legacyQueryParamsSchema = idParamsSchema.extend({ queryId: z.string().min(1).max(255) })
