import { uuidSchema } from "./identifiers.js"
import { z } from "zod"
import { aiModelSelectionSchema } from "./ai-settings.js"
import { workspaceDocumentSchema } from "./workspace.js"

export const generationSchema = z
    .object({
        instruction: z.string().trim().min(1).max(8000),
        datasourceIds: z.array(uuidSchema).min(1).max(10),
        current: workspaceDocumentSchema.optional(),
        targetComponentId: z.string().min(1).max(255).optional(),
        aiModel: aiModelSelectionSchema.optional(),
    })
    .strict()

export type GenerationInput = z.infer<typeof generationSchema>
export type GenerateWorkspaceRequest = z.input<typeof generationSchema>

export const generationResponseSchema = z.object({ document: workspaceDocumentSchema })
