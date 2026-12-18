import {
    aiConnectionResultSchema,
    aiProvidersStateSchema,
    type AiProvider,
    type AiProviderSettingsInput,
    type AiSettingsInput,
} from "@shared/schemas/ai-settings"
import { api } from "./http"

const providersResponse = { schema: aiProvidersStateSchema, message: "服务端返回了无效的模型提供商目录。" }
const testResultResponse = { schema: aiConnectionResultSchema, message: "服务端返回了无效的模型测试结果。" }

export const getAiProviders = () => api("/settings/ai/providers", { response: providersResponse })
export const activateAiProvider = (provider: AiProvider, serviceId: string) =>
    api("/settings/ai/active", { method: "POST", body: { provider, serviceId }, response: providersResponse })
export const saveAiProviderSettings = (body: AiProviderSettingsInput) =>
    api("/settings/ai/providers", { method: "PUT", body, response: providersResponse })
export const testAiSettings = (body: AiSettingsInput) => api("/settings/ai/test", { method: "POST", body, response: testResultResponse })
