import type { FastifyRequest } from "fastify"
import { activateAiProviderSchema } from "../../../shared/schemas/ai-settings.js"
import { parseInput } from "../../http/validation.js"
import type { AiSettingsService } from "../../ai/settings-service.js"

export async function activateAiProvider(request: FastifyRequest, settings: AiSettingsService) {
    const input = parseInput(activateAiProviderSchema, request.body, "请选择已配置的 AI 提供商。")
    return settings.activate(input.provider, input.serviceId)
}
