import { z } from "zod"
import {
    aiProviderSchema,
    aiProviderSettingsInputSchema,
    aiServiceIdSchema,
    aiServiceNameSchema,
    aiSettingsInputSchema,
} from "../../../shared/schemas/ai-settings.js"

const apiKey = aiSettingsInputSchema.shape.apiKey.unwrap()
export const aiConfigSchema = aiSettingsInputSchema.omit({ revision: true, serviceId: true }).extend({ apiKey })
// The record key is the only source of service identity in storage.
const previousProfileSchema = aiProviderSettingsInputSchema.safeExtend({
    apiKey,
    serviceId: z.never().optional(),
    serviceName: z.never().optional(),
})
export const aiProviderConfigSchema = aiProviderSettingsInputSchema.safeExtend({
    apiKey,
    serviceId: z.never().optional(),
    serviceName: aiServiceNameSchema,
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
        for (const [id, config] of Object.entries(state.profiles)) {
            if (aiProviderSchema.safeParse(id).success && config.provider !== id) {
                context.addIssue({ code: "custom", message: "Provider configuration mismatch" })
            }
            const name = config.serviceName.toLowerCase()
            if (names.has(name)) context.addIssue({ code: "custom", message: "Duplicate service name" })
            names.add(name)
        }
        if (state.activeServiceId && !state.profiles[state.activeServiceId]) {
            context.addIssue({ code: "custom", message: "Active service has no configuration" })
        }
    })

export type Configuration = z.infer<typeof configurationSchema>

export const previousConfigurationSchema = z.discriminatedUnion("version", [
    z.strictObject({
        version: z.literal(2),
        activeProvider: aiProviderSchema.nullable(),
        profiles: z.partialRecord(aiProviderSchema, aiConfigSchema),
    }),
    z.strictObject({
        version: z.literal(3),
        activeProvider: aiProviderSchema.nullable(),
        profiles: z.partialRecord(aiProviderSchema, previousProfileSchema),
    }),
])
