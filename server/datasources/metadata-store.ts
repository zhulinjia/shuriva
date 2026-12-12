import { datasourcePreferencesSchema, type DatasourcePreferences } from "../../shared/schemas/datasource-metadata.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { Storage } from "../storage.js"

type MetadataStorage = Pick<Storage, "db" | "open" | "seal">

export class MetadataStore {
    readonly #storage: MetadataStorage

    constructor(storage: MetadataStorage) {
        this.#storage = storage
    }

    read(id: string): DatasourcePreferences {
        const row = this.#storage.db.prepare<[string], { revision: number; encrypted_payload: string }>(
            "SELECT revision, encrypted_payload FROM datasource_metadata WHERE datasource_id = ?",
        ).get(id)
        if (!row) return emptyDatasourcePreferences()
        const payload = this.#storage.open(row.encrypted_payload)
        return datasourcePreferencesSchema.parse({ ...(payload as object), revision: row.revision })
    }

    save(id: string, input: DatasourcePreferences): DatasourcePreferences {
        const next = datasourcePreferencesSchema.parse({ ...input, revision: input.revision + 1 })
        const { revision, ...payload } = next
        this.#storage.db.prepare(
            `INSERT INTO datasource_metadata(datasource_id, revision, encrypted_payload, updated_at)
             VALUES (?, ?, ?, ?) ON CONFLICT(datasource_id) DO UPDATE SET revision = excluded.revision,
             encrypted_payload = excluded.encrypted_payload, updated_at = excluded.updated_at`,
        ).run(id, revision, this.#storage.seal(payload), new Date().toISOString())
        return next
    }
}
