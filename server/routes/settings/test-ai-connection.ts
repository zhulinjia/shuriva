import type { FastifyRequest, FastifyReply } from "fastify"
import { aiSettingsInputSchema } from "../../../shared/schemas/ai-settings.js"
import { withRequestSignal } from "../../http/request-signal.js"
import { parseInput } from "../../http/validation.js"
import type { AiSettingsService } from "../../ai/settings-service.js"

export async function testAiConnection(request: FastifyRequest, reply: FastifyReply, settings: AiSettingsService) {
    const input = parseInput(aiSettingsInputSchema, request.body, "AI 配置无效，请检查服务地址、模型名称和密钥。")
    return withRequestSignal(reply, (signal) => settings.test(input, signal))
}
