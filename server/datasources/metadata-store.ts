import { datasourcePreferencesSchema, type DatasourcePreferences } from "../../shared/schemas/datasource-metadata.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { Storage } from "../storage.js"

import { ruleHistorySchema } from "../../shared/schemas/source-semantics.js"
import type { Baseline } from "./catalog-diff.js"

type MetadataStorage = Pick<Storage, "db" | "open" | "seal">

type Note = DatasourcePreferences["tables"][number]["columns"][number]

// Saving permissions, editing another note, or merely echoing an origin flag
// must never turn an unchanged suggestion into a user-authored fact.
function recordOrigins(next: DatasourcePreferences, previous: DatasourcePreferences) {
    function record(note: Note, prior?: Note) {
        if (!note.description) delete note.origin
        else if (prior?.description === note.description) {
            if (prior.origin) note.origin = prior.origin
            else delete note.origin
        } else if (prior?.description || note.origin !== "ai") note.origin = "user"
    }
    const tables = new Map(previous.tables.map(t => [t.name, t]))
    for (const table of next.tables) {
        const prior = tables.get(table.name)
        record(table, prior)
        const columns = new Map(prior?.columns.map(c => [c.name, c]))
        for (const column of table.columns) record(column, columns.get(column.name))
    }
}

export class MetadataStore {
    readonly #storage: MetadataStorage

    constructor(storage: MetadataStorage) {
        this.#storage = storage
    }

    baseline(id: string) {
        const row = this.#storage.db.prepare<[string], { encrypted_payload: string }>(
            "SELECT encrypted_payload FROM datasource_baselines WHERE datasource_id = ?",
        ).get(id)
        return row ? this.#storage.open(row.encrypted_payload) as Baseline : undefined
    }

    accept(id: string, snapshot: Baseline) {
        this.#storage.db.prepare(
            `INSERT INTO datasource_baselines(datasource_id, encrypted_payload) VALUES (?, ?)
             ON CONFLICT(datasource_id) DO UPDATE SET encrypted_payload = excluded.encrypted_payload`,
        ).run(id, this.#storage.seal(snapshot))
    }

    read(id: string): DatasourcePreferences {
        const row = this.#storage.db.prepare<[string], { revision: number; encrypted_payload: string }>(
            "SELECT revision, encrypted_payload FROM datasource_metadata WHERE datasource_id = ?",
        ).get(id)
        if (!row) return emptyDatasourcePreferences()
        const payload = this.#storage.open(row.encrypted_payload)
        return datasourcePreferencesSchema.parse({ ...(payload as object), revision: row.revision })
    }

    ruleHistory(id: string) {
        const rows = this.#storage.db.prepare<[string], { revision: number; encrypted_payload: string }>(
            "SELECT revision, encrypted_payload FROM datasource_rule_history WHERE datasource_id = ? ORDER BY revision DESC LIMIT 10",
        ).all(id)
        return ruleHistorySchema.parse(rows.map(r => ({ revision: r.revision, semantics: this.#storage.open(r.encrypted_payload) })))
    }

    save(id: string, input: DatasourcePreferences): DatasourcePreferences {
        const next = datasourcePreferencesSchema.parse({ ...input, revision: input.revision + 1 })
        const previous = this.read(id)
        recordOrigins(next, previous)
        const { revision, ...payload } = next
        if (previous.semantics?.length && JSON.stringify(previous.semantics) !== JSON.stringify(next.semantics)) {
            this.#storage.db.prepare("INSERT INTO datasource_rule_history(datasource_id, revision, encrypted_payload) VALUES (?, ?, ?)")
                .run(id, previous.revision, this.#storage.seal(previous.semantics))
            this.#storage.db.prepare(`DELETE FROM datasource_rule_history WHERE datasource_id = ? AND revision NOT IN
                (SELECT revision FROM datasource_rule_history WHERE datasource_id = ? ORDER BY revision DESC LIMIT 10)`).run(id, id)
        }
        this.#storage.db.prepare(
            `INSERT INTO datasource_metadata(datasource_id, revision, encrypted_payload, updated_at)
             VALUES (?, ?, ?, ?) ON CONFLICT(datasource_id) DO UPDATE SET revision = excluded.revision,
             encrypted_payload = excluded.encrypted_payload, updated_at = excluded.updated_at`,
        ).run(id, revision, this.#storage.seal(payload), new Date().toISOString())
        return next
    }
}
