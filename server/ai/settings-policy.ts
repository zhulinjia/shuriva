import type {
    AiModelSelection,
    AiProviderSettingsInput,
    AiProvidersState,
    AiSettingsInput,
    PublicAiProviderSettings,
} from "../../shared/schemas/ai-settings.js"
import { ServiceError } from "../errors.js"
import {
    aiConfigSchema,
    aiProviderConfigSchema,
    type AiConfig,
    type AiProviderConfig,
    type Configuration,
} from "./schemas/configuration.js"
import { aiFailure } from "./failure.js"

type ServiceReference = Pick<AiSettingsInput, "provider" | "serviceId">

function serviceFor(state: Configuration, input: ServiceReference) {
    const saved = state.profiles[input.serviceId]
    if (saved && saved.provider !== input.provider) throw aiFailure("ai_provider_not_configured")
    return saved
}

function runtimeConfig(profile: AiProviderConfig, model: string): AiConfig {
    return { provider: profile.provider, baseUrl: profile.baseUrl, apiKey: profile.apiKey, model }
}

export function selectConfig(state: Configuration, selection?: AiModelSelection): AiConfig {
    const profile = selection ? serviceFor(state, selection) : state.activeServiceId && state.profiles[state.activeServiceId]
    if (!profile) throw aiFailure(selection ? "ai_provider_not_configured" : "ai_not_configured")
    if (selection && selection.serviceRevision !== profile.revision) {
        throw new ServiceError("conflict", "模型服务配置已变化，请刷新并重新选择模型。", "ai_provider_revision_conflict")
    }
    const model = selection?.modelId ?? profile.defaultModel
    if (!profile.models.some((item) => item.id === model && item.enabled)) throw aiFailure("ai_model_not_enabled")
    return runtimeConfig(profile, model)
}

function resolveCredential(
    saved: AiProviderConfig | undefined,
    input: AiSettingsInput | AiProviderSettingsInput,
): string {
    if (input.apiKey) return input.apiKey
    if (!saved) throw aiFailure("ai_key_required")
    if (saved.baseUrl !== input.baseUrl) throw aiFailure("ai_key_endpoint_changed")
    return saved.apiKey
}

export function resolveConfig(state: Configuration, input: AiSettingsInput): AiConfig {
    const saved = serviceFor(state, input)
    const apiKey = resolveCredential(saved, input)
    return aiConfigSchema.parse({ provider: input.provider, baseUrl: input.baseUrl, model: input.model, apiKey })
}

function publicProfile(serviceId: string, profile: AiProviderConfig): PublicAiProviderSettings {
    const { provider, serviceName, baseUrl, models, defaultModel, revision } = profile
    return {
        configured: true,
        provider,
        serviceId,
        serviceName,
        baseUrl,
        models,
        defaultModel,
        revision,
    }
}

export function publicProviders(state: Configuration): AiProvidersState {
    const { activeServiceId, profiles } = state
    return {
        activeServiceId,
        providers: Object.entries(profiles).map(([id, profile]) => publicProfile(id, profile)),
    }
}

function nextRevision(profile: AiProviderConfig | undefined, revision: number): number {
    const current = profile?.revision ?? 0
    if (revision !== current) {
        throw new ServiceError("conflict", "此服务的设置已更新。请重新读取并核对修改后保存。", "ai_provider_revision_conflict")
    }
    return current + 1
}

export function updateProvider(state: Configuration, input: AiProviderSettingsInput): AiProvidersState {
    const saved = serviceFor(state, input)
    const revision = nextRevision(saved, input.revision)
    const apiKey = resolveCredential(saved, input)
    const { serviceName, serviceId } = input
    const name = serviceName.toLowerCase()
    if (Object.entries(state.profiles).some(([key, profile]) => key !== serviceId && profile.serviceName.toLowerCase() === name)) {
        throw new ServiceError("conflict", "服务名称已存在，请换一个名称。", "ai_service_name_conflict")
    }
    const { provider, baseUrl, models, defaultModel } = input
    state.profiles[serviceId] = aiProviderConfigSchema.parse({ provider, serviceName, baseUrl, models, defaultModel, apiKey, revision })
    state.activeServiceId ??= serviceId
    return publicProviders(state)
}

export function activateProvider(state: Configuration, input: ServiceReference): AiProvidersState {
    const saved = serviceFor(state, input)
    if (!saved) throw aiFailure("ai_provider_not_configured")
    state.activeServiceId = input.serviceId
    return publicProviders(state)
}
