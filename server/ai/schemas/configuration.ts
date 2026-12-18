import { z } from "zod"
import {
    aiServiceProfileSchema,
    aiServiceIdSchema,
    aiSettingsInputSchema,
} from "../../../shared/schemas/ai-settings.js"

const apiKey = aiSettingsInputSchema.shape.apiKey.unwrap()
export const aiConfigSchema = aiSettingsInputSchema.omit({ serviceId: true }).extend({ apiKey })
// The record key is the only source of service identity in storage.
export const aiProviderConfigSchema = aiServiceProfileSchema.safeExtend({
    apiKey,
    revision: z.int().positive(),
})

export type AiConfig = z.infer<typeof aiConfigSchema>
export type AiProviderConfig = z.infer<typeof aiProviderConfigSchema>

export const configurationSchema = z
    .object({
        version: z.literal(4),
        activeServiceId: aiServiceIdSchema.nullable(),
        profiles: z.record(aiServiceIdSchema, aiProviderConfigSchema),
    })
    .strict()
    .superRefine((state, context) => {
        const names = new Set<string>()
        for (const config of Object.values(state.profiles)) {
            const name = config.serviceName.toLowerCase()
            if (names.has(name)) context.addIssue({ code: "custom", message: "Duplicate service name" })
            names.add(name)
        }
        if (state.activeServiceId && !state.profiles[state.activeServiceId]) {
            context.addIssue({ code: "custom", message: "Active service has no configuration" })
        }
    })

export type Configuration = z.infer<typeof configurationSchema>
