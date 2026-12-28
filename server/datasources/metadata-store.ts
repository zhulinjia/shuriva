import { datasourcePreferencesSchema, METADATA_REQUEST_BODY_BYTES, type DatasourcePreferences } from "../../shared/schemas/datasource-metadata.js"
import { emptyDatasourcePreferences, selectableTable } from "../../shared/datasource-metadata.js"
import { identifier } from "../../shared/schemas/table-query.js"
import type { Storage } from "../storage.js"
import { ServiceError } from "../errors.js"
import type { Baseline } from "./catalog-diff.js"

type MetadataStorage = Pick<Storage, "db" | "open" | "seal">
type InitialTable = Parameters<typeof selectableTable>[0] & { columns: readonly { name: string }[] }

type Note = DatasourcePreferences["tables"][number]["columns"][number]

// Count generated origin flags and leave room for file revision checks on the next edit.
function assertEditable(preferences: DatasourcePreferences) {
    const body = { ...preferences, expectedFileRevision: Number.MAX_SAFE_INTEGER }
    if (Buffer.byteLength(JSON.stringify(body)) > METADATA_REQUEST_BODY_BYTES)
        throw new ServiceError("invalid_input", "数据源设置超过大小上限，请精简说明后再保存。")
}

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

    // Insert the creation snapshot at revision zero. A read, refresh or replay must never grant access.
    initialize(id: string, tables: readonly InitialTable[]) {
        const initial = emptyDatasourcePreferences()
        initial.access.tables = tables.filter(selectableTable).map(table => ({
            name: table.name,
            columns: table.columns.filter(c => identifier.safeParse(c.name).success).map(({ name }) => ({ name, allowAiValues: false, permissionOrigin: "auto" as const })),
        }))
        const checked = datasourcePreferencesSchema.parse(initial)
        assertEditable(checked)
        const { revision, ...payload } = checked
        this.#storage.db.prepare(
            "INSERT INTO datasource_metadata(datasource_id, revision, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)",
        ).run(id, revision, this.#storage.seal(payload), new Date().toISOString())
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
        const parsed = datasourcePreferencesSchema.safeParse({ ...(payload as object), revision: row.revision })
        if (!parsed.success) throw new ServiceError("conflict", "数据源配置不符合当前权限协议，无法读取或覆盖。")
        return parsed.data
    }

    save(id: string, input: DatasourcePreferences): DatasourcePreferences {
        const next = datasourcePreferencesSchema.parse({ ...input, revision: input.revision + 1 })
        const previous = this.read(id)
        recordOrigins(next, previous)
        assertEditable(next)
        const { revision, ...payload } = next
        this.#storage.db.prepare(
            `INSERT INTO datasource_metadata(datasource_id, revision, encrypted_payload, updated_at)
             VALUES (?, ?, ?, ?) ON CONFLICT(datasource_id) DO UPDATE SET revision = excluded.revision,
             encrypted_payload = excluded.encrypted_payload, updated_at = excluded.updated_at`,
        ).run(id, revision, this.#storage.seal(payload), new Date().toISOString())
        return next
    }
}
