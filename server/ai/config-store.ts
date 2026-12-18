import type { ReadableStorage, Storage } from "../storage.js"
import { ServiceError } from "../errors.js"
import { configurationSchema, type Configuration } from "./schemas/configuration.js"

export function readConfiguration(storage: ReadableStorage): Configuration {
    const row = storage.db.prepare("SELECT value FROM settings WHERE key = 'ai'").get() as { value: string } | undefined
    if (!row) return { version: 4, activeServiceId: null, profiles: {} }
    const current = configurationSchema.safeParse(storage.open(row.value))
    if (!current.success) throw new ServiceError("conflict", "模型配置格式无效，请核对实例配置。", "ai_configuration_invalid")
    return current.data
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
