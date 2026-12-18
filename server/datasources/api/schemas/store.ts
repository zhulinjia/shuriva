import { z } from "zod"
import { apiKeySchema, apiRevisionSchema, apiSourceSchema } from "../../../../shared/schemas/api-source.js"

export const savedApiSchema = z.strictObject({ source: apiSourceSchema, revisions: z.record(apiKeySchema, apiRevisionSchema) })
