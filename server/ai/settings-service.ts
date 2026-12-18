import type { AiConnectionResult, AiModelSelection, AiProvider, AiProviderSettingsInput, AiSettingsInput } from "../../shared/schemas/ai-settings.js"
import type { AiSettingsStore } from "./config-store.js"
import type { AiConfig } from "./schemas/configuration.js"
import { activateProvider, publicProviders, resolveConfig, selectConfig, updateProvider } from "./settings-policy.js"

type SettingsStore = Pick<AiSettingsStore, "read" | "change">
type ConnectionTester = (config: AiConfig, signal?: AbortSignal) => Promise<AiConnectionResult>

export class AiSettingsService {
    readonly #store: SettingsStore
    readonly #testConnection: ConnectionTester

    constructor(store: SettingsStore, testConnection: ConnectionTester) {
        this.#store = store
        this.#testConnection = testConnection
    }

    listProviders() {
        return publicProviders(this.#store.read())
    }

    activate(provider: AiProvider, serviceId: string) {
        return this.#store.change((state) => activateProvider(state, { provider, serviceId }))
    }

    updateProvider(input: AiProviderSettingsInput) {
        return this.#store.change((state) => updateProvider(state, input))
    }

    test(input: AiSettingsInput, signal?: AbortSignal) {
        return this.#testConnection(resolveConfig(this.#store.read(), input), signal)
    }

    activeModel() {
        const state = this.#store.read()
        const config = selectConfig(state)
        const id = state.activeServiceId!
        return { config, version: JSON.stringify([id, state.profiles[id]!.revision]) }
    }

    select(selection?: AiModelSelection) {
        return selectConfig(this.#store.read(), selection)
    }
}
