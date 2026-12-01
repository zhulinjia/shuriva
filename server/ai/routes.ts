import type { FastifyInstance } from "fastify"
import { z } from "zod"
import type { DatasourceService } from "../datasources/service.js"
import { aiProviderSchema, aiProviderSettingsInputSchema, aiSettingsInputSchema } from "../../src/shared/ai-settings.js"
import { parseInput } from "../http.js"
import type { Storage } from "../storage.js"
import {
    activateAiProvider,
    publicAiConfig,
    readAiConfig,
    readAiProviders,
    resolveAiConfig,
    saveAiConfig,
    saveAiProviderSettings,
} from "./config-store.js"
import { generationSchema } from "./contracts.js"
import { testAiConnection } from "./provider.js"
import { generateWorkspace } from "./service.js"

export function registerAiRoutes(app: FastifyInstance, storage: Storage, sources: DatasourceService): void {
    app.get("/api/settings/ai", async () => publicAiConfig(readAiConfig(storage)))
    app.get("/api/settings/ai/providers", async () => readAiProviders(storage))
    app.put("/api/settings/ai/providers", async (request) => {
        const input = parseInput(aiProviderSettingsInputSchema, request.body, "AI 配置无效，请检查连接信息、模型 ID 和默认模型。")
        return saveAiProviderSettings(storage, input)
    })
    app.post("/api/settings/ai/active", async (request) => {
        const input = parseInput(z.object({ provider: aiProviderSchema }).strict(), request.body, "请选择已配置的 AI 提供商。")
        return activateAiProvider(storage, input.provider)
    })

    app.put("/api/settings/ai", async (request) => {
        const input = parseInput(aiSettingsInputSchema, request.body, "AI 配置无效，请检查服务地址、模型名称和密钥。")
        const config = resolveAiConfig(storage, input)
        saveAiConfig(storage, config)
        return publicAiConfig(config)
    })

    app.post("/api/settings/ai/test", async (request) => {
        const input = parseInput(aiSettingsInputSchema, request.body, "AI 配置无效，请检查服务地址、模型名称和密钥。")
        return testAiConnection(resolveAiConfig(storage, input))
    })

    app.post("/api/ai/generate", async (request, reply) => {
        const input = parseInput(generationSchema, request.body, "Invalid generation request")
        const cancelled = new AbortController()
        const onClose = () => {
            if (!reply.raw.writableEnded) cancelled.abort()
        }
        reply.raw.once("close", onClose)
        try {
            const document = await generateWorkspace(storage, sources, input, {
                signal: cancelled.signal,
                onToolEvent: (event) => request.log.info({ aiTool: event }, "AI workspace tool completed"),
                onDraftRejected: (diagnostics) => request.log.warn({ aiDraftIssues: diagnostics }, "AI workspace draft rejected"),
            })
            return { document }
        } finally {
            reply.raw.off("close", onClose)
        }
    })
}
