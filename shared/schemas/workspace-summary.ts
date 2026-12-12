import { uuidSchema } from "./identifiers.js"
import { z } from "zod"

export const workspaceSummarySchema = z.strictObject({
    id: uuidSchema,
    revision: z.number().int().positive(),
    updatedAt: z.string(),
    title: z.string(),
    description: z.string(),
    datasourceIds: z.array(uuidSchema),
    componentCount: z.number().int().nonnegative(),
    unavailable: z.boolean(),
})

export const workspaceSummaryListSchema = z.array(workspaceSummarySchema)

export type WorkspaceSummary = z.infer<typeof workspaceSummarySchema>
