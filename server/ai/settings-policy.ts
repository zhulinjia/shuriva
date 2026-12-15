import { AI_PROVIDER_PRESETS, aiModelLabel, initialAiModels } from "../../shared/ai-settings.js"
import { aiProviderSchema } from "../../shared/schemas/ai-settings.js"
import type {
    AiModelSelection,
    AiProvider,
    AiProviderSettingsInput,
    AiProvidersState,
    AiSettingsInput,
    PublicAiProviderSettings,
    PublicAiSettings,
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

function requiresServiceId(state: Configuration, provider: AiProvider) {
    return Object.entries(state.profiles).some(([id, profile]) => id !== provider && profile.provider === provider)
}

function serviceFor(state: Configuration, input: ServiceReference) {
    // Legacy clients can drop service IDs. The active service may also have changed in a different session.
    if (!input.serviceId && requiresServiceId(state, input.provider)) {
        throw new ServiceError("conflict", "模型服务已更新，请刷新页面并重新选择服务。", "ai_service_id_required")
    }
    const id = input.serviceId ?? input.provider
    const saved = state.profiles[id]
    if ((saved && saved.provider !== input.provider) || (aiProviderSchema.safeParse(id).success && id !== input.provider)) {
        throw aiFailure("ai_provider_not_configured")
    }
    return { id, saved }
}

function runtimeConfig(profile: AiProviderConfig, model: string): AiConfig {
    return { provider: profile.provider, baseUrl: profile.baseUrl, apiKey: profile.apiKey, model }
}

export function defaultConfig(state: Configuration, provider?: AiProvider): AiConfig | null {
    const active = state.activeServiceId ? state.profiles[state.activeServiceId] : undefined
    let profile = active
    if (provider) {
        // Evaluation by protocol has no service ID. Do not guess between several inactive services.
        const matches = Object.values(state.profiles).filter((item) => item.provider === provider)
        profile = state.profiles[provider] ?? (active?.provider === provider ? active : matches.length === 1 ? matches[0] : undefined)
    }
    return profile ? runtimeConfig(profile, profile.defaultModel) : null
}

export function selectConfig(state: Configuration, selection?: AiModelSelection): AiConfig {
    const profile = selection ? serviceFor(state, selection).saved : state.activeServiceId && state.profiles[state.activeServiceId]
    if (!profile) throw aiFailure(selection ? "ai_provider_not_configured" : "ai_not_configured")
    if (selection && "serviceRevision" in selection && selection.serviceRevision !== (profile.revision ?? 0)) {
        throw new ServiceError("conflict", "模型服务配置已变化，请刷新并重新选择模型。", "ai_provider_revision_conflict")
    }
    const model = selection?.modelId ?? profile.defaultModel
    if (!profile.models.some((item) => item.id === model && item.enabled)) throw aiFailure("ai_model_not_enabled")
    return runtimeConfig(profile, model)
}

export function publicConfig(state: Configuration, serviceId = state.activeServiceId): PublicAiSettings {
    const profile = serviceId && state.profiles[serviceId]
    if (!profile) return { configured: false }
    return {
        configured: true,
        provider: profile.provider,
        ...(requiresServiceId(state, profile.provider) && { serviceId }),
        baseUrl: profile.baseUrl,
        model: profile.defaultModel,
        revision: profile.revision ?? 0,
    }
}

function resolveCredential(
    saved: AiProviderConfig | undefined,
    input: AiSettingsInput | AiProviderSettingsInput,
    hasActive: boolean,
): string {
    if (input.apiKey) return input.apiKey
    if (!saved) throw aiFailure(hasActive && !input.serviceId ? "ai_key_provider_changed" : "ai_key_required")
    if (saved.baseUrl !== input.baseUrl) throw aiFailure("ai_key_endpoint_changed")
    return saved.apiKey
}

export function resolveConfig(state: Configuration, input: AiSettingsInput): AiConfig {
    const { saved } = serviceFor(state, input)
    const apiKey = resolveCredential(saved, input, !!state.activeServiceId)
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
        model: defaultModel,
        defaultModel,
        revision: revision ?? 0,
    }
}

export function publicProviders(state: Configuration): AiProvidersState {
    const { activeServiceId, profiles } = state
    // Keep the original four positions for legacy clients, then append additional services.
    const providers = aiProviderSchema.options.map((provider): PublicAiProviderSettings => {
        const profile = profiles[provider]
        return profile ? publicProfile(provider, profile) : { configured: false, provider }
    })
    for (const [id, profile] of Object.entries(profiles)) {
        if (id !== profile.provider) providers.push(publicProfile(id, profile))
    }
    return {
        activeServiceId,
        activeProvider: activeServiceId ? profiles[activeServiceId]!.provider : null,
        providers,
    }
}

function nextRevision(profile: AiProviderConfig | undefined, revision?: number): number {
    const current = profile?.revision ?? 0
    if ((profile && revision === undefined) || (revision ?? 0) !== current) {
        throw new ServiceError("conflict", "此服务的设置已更新。请重新读取并核对修改后保存。", "ai_provider_revision_conflict")
    }
    return current + 1
}

function saveProfile(state: Configuration, input: AiProviderSettingsInput) {
    const { id, saved } = serviceFor(state, input)
    const revision = nextRevision(saved, input.revision)
    const apiKey = resolveCredential(saved, input, !!state.activeServiceId)
    const serviceName = input.serviceName ?? saved?.serviceName ?? AI_PROVIDER_PRESETS[input.provider].label
    const name = serviceName.toLowerCase()
    if (Object.entries(state.profiles).some(([key, profile]) => key !== id && profile.serviceName.toLowerCase() === name)) {
        throw new ServiceError("conflict", "服务名称已存在，请换一个名称。", "ai_service_name_conflict")
    }
    const { provider, baseUrl, models, defaultModel } = input
    state.profiles[id] = aiProviderConfigSchema.parse({ provider, serviceName, baseUrl, models, defaultModel, apiKey, revision })
    state.activeServiceId ??= id
}

export function updateLegacyConfig(state: Configuration, input: AiSettingsInput): PublicAiSettings {
    const { id, saved } = serviceFor(state, input)
    if (!saved && id !== input.provider) throw aiFailure("ai_provider_not_configured")
    const { model, ...fields } = input
    const models =
        saved?.models.map((item) => (item.id === model ? { ...item, enabled: true } : item)) ?? initialAiModels(input.provider, model)
    if (!models.some((item) => item.id === model)) {
        if (models.length >= 50) throw new ServiceError("invalid_input", "每个服务最多配置 50 个模型。")
        models.push({ id: model, label: aiModelLabel(model), enabled: true })
    }
    saveProfile(state, { ...fields, models, defaultModel: model })
    return publicConfig(state, id)
}

export function updateProvider(state: Configuration, input: AiProviderSettingsInput): AiProvidersState {
    saveProfile(state, input)
    return publicProviders(state)
}

export function activateProvider(state: Configuration, input: ServiceReference): AiProvidersState {
    const { id, saved } = serviceFor(state, input)
    if (!saved) throw aiFailure("ai_provider_not_configured")
    state.activeServiceId = id
    return publicProviders(state)
}
