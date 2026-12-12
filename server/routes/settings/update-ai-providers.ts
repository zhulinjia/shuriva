import type { FastifyRequest } from "fastify"
import { aiProviderSettingsInputSchema } from "../../../shared/schemas/ai-settings.js"
import { parseInput } from "../../http/validation.js"
import type { AiSettingsService } from "../../ai/settings-service.js"

export async function updateAiProviders(request: FastifyRequest, settings: AiSettingsService) {
    const input = parseInput(aiProviderSettingsInputSchema, request.body, "AI 配置无效，请检查连接信息、模型 ID 和默认模型。")
    return settings.updateProvider(input)
}
