import { z } from "zod"

export const aiProviderSchema = z.enum(["deepseek", "openai", "anthropic", "custom"])
export type AiProvider = z.infer<typeof aiProviderSchema>
export const aiServiceIdSchema = z.uuid().toLowerCase()
export const aiServiceNameSchema = z.string().trim().min(1, "请填写服务名称。").max(80, "服务名称最多 80 个字符。")

function isSupportedServiceUrl(value: string): boolean {
    try {
        const url = new URL(value)
        return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !value.includes("?") && !value.includes("#")
    } catch {
        return false
    }
}

export const aiSettingsInputSchema = z
    .object({
        provider: aiProviderSchema,
        serviceId: aiServiceIdSchema,
        baseUrl: z
            .string()
            .trim()
            .min(1, "请填写服务地址。")
            .max(2048, "服务地址过长。")
            .refine(isSupportedServiceUrl, "请填写 HTTP 或 HTTPS 服务地址，且不要包含账号、查询参数或片段。")
            .transform((value) => new URL(value).href.replace(/\/+$/, "")),
        model: z.string().trim().min(1, "请填写模型名称。").max(255, "模型名称最多 255 个字符。"),
        apiKey: z.string().trim().min(1, "请填写 API 密钥。").max(4096, "API 密钥过长。").optional(),
    })
    .strict()

export type AiSettingsInput = z.infer<typeof aiSettingsInputSchema>
export const aiModelSchema = z
    .object({
        id: z.string().trim().min(1, "请填写 API 模型 ID。").max(255, "模型 ID 最多 255 个字符。"),
        label: z.string().trim().min(1, "请填写模型显示名称。").max(80, "显示名称最多 80 个字符。"),
        enabled: z.boolean(),
    })
    .strict()
export type AiModel = z.infer<typeof aiModelSchema>

export const aiServiceProfileSchema = aiSettingsInputSchema
    .omit({ model: true, serviceId: true })
    .extend({
        serviceName: aiServiceNameSchema,
        revision: z.int().nonnegative(),
        models: z.array(aiModelSchema).min(1, "请至少添加一个模型。").max(50, "每个服务最多配置 50 个模型。"),
        defaultModel: aiModelSchema.shape.id,
    })
    .superRefine((input, context) => {
        const seen = new Set<string>()
        input.models.forEach((model, index) => {
            if (seen.has(model.id))
                context.addIssue({ code: "custom", path: ["models", index, "id"], message: "同一服务不能配置重复的模型 ID。" })
            seen.add(model.id)
        })
        if (!input.models.some((model) => model.id === input.defaultModel && model.enabled)) {
            context.addIssue({ code: "custom", path: ["defaultModel"], message: "请启用至少一个模型，并将已启用的模型设为默认。" })
        }
    })
export const aiProviderSettingsInputSchema = aiServiceProfileSchema.safeExtend({ serviceId: aiServiceIdSchema })
export type AiProviderSettingsInput = z.infer<typeof aiProviderSettingsInputSchema>

export const activateAiProviderSchema = z.strictObject({ provider: aiProviderSchema, serviceId: aiServiceIdSchema })
export const aiModelSelectionSchema = activateAiProviderSchema.extend({ modelId: aiModelSchema.shape.id, serviceRevision: z.int().nonnegative() })
export type AiModelSelection = z.infer<typeof aiModelSelectionSchema>
const publicProfile = z.strictObject({
    configured: z.literal(true),
    provider: aiProviderSchema,
    serviceId: aiServiceIdSchema,
    serviceName: aiServiceNameSchema,
    baseUrl: z.string(),
    defaultModel: aiModelSchema.shape.id,
    models: z.array(aiModelSchema),
    revision: z.int().positive(),
})
export const aiProvidersStateSchema = z.strictObject({
    activeServiceId: aiServiceIdSchema.nullable(),
    providers: z.array(publicProfile),
})
export const aiConnectionResultSchema = z.object({
    ok: z.literal(true),
    provider: aiProviderSchema,
    model: z.string(),
    elapsedMs: z.number().nonnegative(),
})
export type PublicAiProviderSettings = z.infer<typeof publicProfile>
export type AiProvidersState = z.infer<typeof aiProvidersStateSchema>
export type AiConnectionResult = z.infer<typeof aiConnectionResultSchema>
