import type { ReadableStorage, Storage } from "../storage.js"
import { AI_PROVIDER_PRESETS, initialAiModels } from "../../shared/ai-settings.js"
import type { AiProvider, AiSettingsInput } from "../../shared/schemas/ai-settings.js"
import {
    aiConfigSchema,
    configurationSchema,
    previousConfigurationSchema,
    type AiConfig,
    type AiProviderConfig,
    type Configuration,
} from "./schemas/configuration.js"
import { defaultConfig, updateLegacyConfig } from "./settings-policy.js"

function upgradeProfile(config: AiConfig | Omit<AiProviderConfig, "serviceName">): AiProviderConfig {
    const serviceName = AI_PROVIDER_PRESETS[config.provider].label
    if ("models" in config) return { ...config, serviceName }
    return {
        serviceName,
        provider: config.provider,
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        models: initialAiModels(config.provider, config.model),
        defaultModel: config.model,
    }
}

export function readConfiguration(storage: ReadableStorage): Configuration {
    const row = storage.db.prepare("SELECT value FROM settings WHERE key = 'ai'").get() as { value: string } | undefined
    if (!row) return { version: 4, activeServiceId: null, profiles: {} }
    const value = storage.open(row.value)
    if (typeof value === "object" && value !== null && "version" in value) {
        if (value.version === 4) return configurationSchema.parse(value)
        const previous = previousConfigurationSchema.parse(value)
        return configurationSchema.parse({
            version: 4,
            activeServiceId: previous.activeProvider,
            profiles: Object.fromEntries(
                Object.entries(previous.profiles).map(([provider, config]) => [provider, upgradeProfile(config!)]),
            ),
        })
    }
    const legacy = aiConfigSchema.parse(value)
    return { version: 4, activeServiceId: legacy.provider, profiles: { [legacy.provider]: upgradeProfile(legacy) } }
}

function writeConfiguration(storage: Storage, state: Configuration): void {
    storage.db
        .prepare("INSERT INTO settings(key, value) VALUES ('ai', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(storage.seal(configurationSchema.parse(state)))
}

export class AiSettingsStore {
    readonly #storage: Storage

    constructor(storage: Storage) {
        this.#storage = storage
    }

    read() {
        return readConfiguration(this.#storage)
    }

    change<T>(apply: (state: Configuration) => T): T {
        return this.#storage.db
            .transaction(() => {
                const state = this.read()
                const result = apply(state)
                writeConfiguration(this.#storage, state)
                return result
            })
            .immediate()
    }
}

export function readAiConfig(storage: ReadableStorage, provider?: AiProvider): AiConfig | null {
    return defaultConfig(readConfiguration(storage), provider)
}

export function saveAiConfig(storage: Storage, input: AiSettingsInput) {
    return new AiSettingsStore(storage).change((state) => updateLegacyConfig(state, input))
}
