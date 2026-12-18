import { AiSettingsStore } from "../../server/ai/config-store.js"
import { updateProvider } from "../../server/ai/settings-policy.js"
import type { Storage } from "../../server/storage.js"
import { AI_PROVIDER_PRESETS, aiModelLabel } from "../../shared/ai-settings.js"
import type { AiProvider, AiProviderSettingsInput } from "../../shared/schemas/ai-settings.js"

export const fixtureServiceId = "71b8459e-0e16-40da-9aeb-d2a8775e59cb"

type ModelFixture = {
    baseUrl: string
    model: string
    provider?: AiProvider
    serviceId?: string
    apiKey?: string
    revision?: number
}

export function providerInput({ baseUrl, model, provider = "custom", serviceId = fixtureServiceId, apiKey, revision = 0 }: ModelFixture): AiProviderSettingsInput {
    return {
        provider, serviceId, revision, baseUrl, apiKey, serviceName: AI_PROVIDER_PRESETS[provider].label,
        models: [{ id: model, label: aiModelLabel(model), enabled: true }], defaultModel: model,
    }
}

export function seedModelService(storage: Storage, options: ModelFixture) {
    new AiSettingsStore(storage).change((state) => updateProvider(state, providerInput(options)))
}
