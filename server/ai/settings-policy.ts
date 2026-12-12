import { aiModelLabel, initialAiModels } from "../../shared/ai-settings.js"
import { aiProviderSchema } from "../../shared/schemas/ai-settings.js"
import type { AiModelSelection, AiProvider, AiProviderSettingsInput, AiProvidersState, AiSettingsInput, PublicAiSettings } from "../../shared/schemas/ai-settings.js"
import { ServiceError } from "../errors.js"
import { aiConfigSchema, aiProviderConfigSchema, type AiConfig, type AiProviderConfig, type Configuration } from "./schemas/configuration.js"
import { aiFailure } from "./failure.js"

function runtimeConfig(profile: AiProviderConfig, model: string): AiConfig {
    return { provider: profile.provider, baseUrl: profile.baseUrl, apiKey: profile.apiKey, model }
}

export function defaultConfig(state: Configuration, provider = state.activeProvider): AiConfig | null {
    const profile = provider ? state.profiles[provider] : null
    return profile ? runtimeConfig(profile, profile.defaultModel) : null
}

export function selectConfig(state: Configuration, selection?: AiModelSelection): AiConfig {
    const provider = selection?.provider ?? state.activeProvider
    const profile = provider ? state.profiles[provider] : null
    if (!profile) throw aiFailure(selection ? "ai_provider_not_configured" : "ai_not_configured")
    const model = selection?.modelId ?? profile.defaultModel
    if (!profile.models.some((item) => item.id === model && item.enabled)) throw aiFailure("ai_model_not_enabled")
    return runtimeConfig(profile, model)
}

export function publicConfig(state: Configuration, provider = state.activeProvider): PublicAiSettings {
    const config = defaultConfig(state, provider)
    if (!config) return { configured: false }
    return { configured: true, provider: config.provider, baseUrl: config.baseUrl, model: config.model, revision: state.profiles[config.provider]?.revision ?? 0 }
}

function resolveCredential(state: Configuration, input: { provider: AiProvider; baseUrl: string; apiKey?: string }): string {
    if (input.apiKey) return input.apiKey
    const saved = state.profiles[input.provider]
    if (!saved) throw aiFailure(state.activeProvider ? "ai_key_provider_changed" : "ai_key_required")
    if (saved.baseUrl !== input.baseUrl) throw aiFailure("ai_key_endpoint_changed")
    return saved.apiKey
}

export function resolveConfig(state: Configuration, input: AiSettingsInput): AiConfig {
    return aiConfigSchema.parse({ provider: input.provider, baseUrl: input.baseUrl, model: input.model, apiKey: resolveCredential(state, input) })
}

export function publicProviders(state: Configuration): AiProvidersState {
    return {
        activeProvider: state.activeProvider,
        providers: aiProviderSchema.options.map((provider) => {
            const profile = state.profiles[provider]
            if (!profile) return { configured: false, provider }
            const { baseUrl, models, defaultModel, revision } = profile
            return { configured: true, provider, baseUrl, models, model: defaultModel, defaultModel, revision: revision ?? 0 }
        }),
    }
}

function nextRevision(state: Configuration, input: { provider: AiProvider; revision?: number }): number {
    const profile = state.profiles[input.provider]
    const current = profile?.revision ?? 0
    if ((profile && input.revision === undefined) || (input.revision ?? 0) !== current) {
        throw new ServiceError("conflict", "此提供商的设置已更新。请重新读取并核对修改后保存。", "ai_provider_revision_conflict")
    }
    return current + 1
}

export function updateLegacyConfig(state: Configuration, input: AiSettingsInput): PublicAiSettings {
    const revision = nextRevision(state, input)
    const config = resolveConfig(state, input)
    const previous = state.profiles[config.provider]
    const models = previous?.models.map((model) => model.id === config.model ? { ...model, enabled: true } : model)
        ?? initialAiModels(config.provider, config.model)
    if (!models.some((model) => model.id === config.model)) models.push({ id: config.model, label: aiModelLabel(config.model), enabled: true })
    state.profiles[config.provider] = {
        provider: config.provider, baseUrl: config.baseUrl, apiKey: config.apiKey, models, defaultModel: config.model,
        revision,
    }
    state.activeProvider ??= config.provider
    return publicConfig(state, config.provider)
}

export function updateProvider(state: Configuration, input: AiProviderSettingsInput): AiProvidersState {
    const revision = nextRevision(state, input)
    state.profiles[input.provider] = aiProviderConfigSchema.parse({ ...input, apiKey: resolveCredential(state, input), revision })
    state.activeProvider ??= input.provider
    return publicProviders(state)
}

export function activateProvider(state: Configuration, provider: AiProvider): AiProvidersState {
    if (!state.profiles[provider]) throw aiFailure("ai_provider_not_configured")
    state.activeProvider = provider
    return publicProviders(state)
}
