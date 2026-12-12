import { z } from "zod"
import { aiProviderSchema, aiProviderSettingsInputSchema, aiSettingsInputSchema } from "../../../shared/schemas/ai-settings.js"

export const aiConfigSchema = aiSettingsInputSchema.omit({ revision: true }).extend({ apiKey: aiSettingsInputSchema.shape.apiKey.unwrap() })
export const aiProviderConfigSchema = aiProviderSettingsInputSchema.safeExtend({ apiKey: aiSettingsInputSchema.shape.apiKey.unwrap() })

export type AiConfig = z.infer<typeof aiConfigSchema>
export type AiProviderConfig = z.infer<typeof aiProviderConfigSchema>

export const configurationSchema = z
    .object({
        version: z.literal(3),
        activeProvider: aiProviderSchema.nullable(),
        profiles: z.partialRecord(aiProviderSchema, aiProviderConfigSchema),
    })
    .strict()
    .superRefine((state, context) => {
        for (const [provider, config] of Object.entries(state.profiles)) {
            if (config?.provider !== provider) context.addIssue({ code: "custom", message: "Provider configuration mismatch" })
        }
        if (state.activeProvider && !state.profiles[state.activeProvider]) {
            context.addIssue({ code: "custom", message: "Active provider has no configuration" })
        }
    })

export type Configuration = z.infer<typeof configurationSchema>

export const previousConfigurationSchema = z
    .object({
        version: z.literal(2),
        activeProvider: aiProviderSchema.nullable(),
        profiles: z.partialRecord(aiProviderSchema, aiConfigSchema),
    })
    .strict()
