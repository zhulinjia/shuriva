import { AI_PROVIDER_PRESETS, initialAiModels } from "@shared/ai-settings"
import type {
    AiConnectionResult,
    AiModel,
    AiProvider,
    AiProviderSettingsInput,
    PublicAiProviderSettings,
} from "@shared/schemas/ai-settings"

export type AiModelDraft = AiModel & { rowKey: string }
export type AiModelTestResult = AiConnectionResult & { source: "row" | "default" }
export type AiProviderDraft = {
    provider: AiProvider
    serviceId: string
    serviceName: string
    revision: number
    baseUrl: string
    apiKey: string
    models: AiModelDraft[]
    defaultModel: string
}

export function initialProviderDraft(serviceId: string, saved: PublicAiProviderSettings | { provider: AiProvider; configured: false }): AiProviderDraft {
    const provider = saved.provider
    const models = saved.configured ? saved.models : initialAiModels(provider)
    return {
        provider,
        serviceId,
        serviceName: saved.configured ? saved.serviceName : provider === "custom" ? "" : AI_PROVIDER_PRESETS[provider].label,
        revision: saved.configured ? saved.revision : 0,
        baseUrl: saved.configured ? saved.baseUrl : AI_PROVIDER_PRESETS[provider].baseUrl,
        apiKey: "",
        defaultModel: saved.configured ? saved.defaultModel : AI_PROVIDER_PRESETS[provider].defaultModel,
        models: (models.length ? models : [{ id: "", label: "", enabled: true }]).map((model, index) => ({
            ...model,
            rowKey: `initial-${index}`,
        })),
    }
}

export function providerDraftInput(provider: AiProvider, draft: AiProviderDraft): AiProviderSettingsInput {
    return {
        provider,
        serviceId: draft.serviceId,
        serviceName: draft.serviceName,
        revision: draft.revision,
        baseUrl: draft.baseUrl,
        apiKey: draft.apiKey.trim() || undefined,
        defaultModel: draft.defaultModel,
        models: draft.models.map(({ id, label, enabled }) => ({ id, label, enabled })),
    }
}

export function changeModel(draft: AiProviderDraft, rowKey: string, patch: Partial<AiModel>): AiProviderDraft {
    const previous = draft.models.find((model) => model.rowKey === rowKey)
    if (!previous) return draft
    const models = draft.models.map((model) => (model.rowKey === rowKey ? { ...model, ...patch } : model))
    let defaultModel = draft.defaultModel
    if (previous.id === defaultModel) {
        defaultModel = patch.id ?? defaultModel
        if (patch.enabled === false) defaultModel = models.find((model) => model.enabled)?.id ?? defaultModel
    }
    return { ...draft, models, defaultModel }
}
