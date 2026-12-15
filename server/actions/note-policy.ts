import type { NoteBinding, NoteReference } from "../../shared/schemas/note-action.js"
import type { DatasourceTable } from "../../shared/schemas/datasource-metadata.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { Datasource } from "../datasources/contracts.js"
import type { NoteTarget } from "../datasources/note-contracts.js"
import { ServiceError } from "../errors.js"
import type { Storage } from "../storage.js"

// One explicit grant per isolated source. Only the trusted composition root supplies credentials.
export type NoteGrant = Omit<NoteTarget, "source" | "filters" | "writer"> & {
    sourceId: string
    enabled: boolean
    canReadDiff: boolean
    /** Trusted configuration must increase this on every permission change, including re-enabling. */
    revision: number
    writer?: NoteTarget["writer"]
}
export type NotePilot = { grants(): readonly NoteGrant[]; reviewer?: "local-operator" }

export function denied(): never {
    throw new ServiceError("forbidden", "当前无法核对或修改此记录，请检查操作授权和记录范围。", "note_unavailable")
}

export class NotePolicy {
    readonly #pilot: NotePilot
    readonly #require: (id: string) => Datasource
    readonly #storage: Pick<Storage, "fingerprint">

    constructor(pilot: NotePilot, requireSource: (id: string) => Datasource, storage: Pick<Storage, "fingerprint">) {
        this.#pilot = pilot
        this.#require = requireSource
        this.#storage = storage
    }

    private resolve(id: string, review = false) {
        const matches = this.#pilot.grants().filter((grant) => grant.sourceId === id)
        const grant = matches[0]
        if (matches.length !== 1 || !grant || !Number.isSafeInteger(grant.revision) || grant.revision < 1 ||
            !grant.scopeValue || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(grant.resourceId) || !grant.verifier?.password ||
            new Set([grant.keyField, grant.versionField, grant.noteField, grant.scopeField]).size !== 4) denied()
        if (this.#pilot.reviewer !== "local-operator" ||
            (!review && (grant.enabled !== true || grant.canReadDiff !== true || !grant.writer?.password))) denied()
        const source = this.#require(id)
        if (source.engine !== "postgresql" || source.id !== id) denied()
        const { host, database, port, schema, user } = source.config
        if (host !== "127.0.0.1" || database !== "shuriva_note_" + grant.resourceId.replaceAll("-", "") ||
            schema !== "public" || !/^[a-f0-9]{32}$/.test(database.slice(13))) denied()
        const policy = this.#storage.fingerprint(JSON.stringify(["support.note.update", 1, id, host, port, database, schema, user,
            grant.revision, grant.resourceId, grant.table, grant.keyField, grant.noteField, grant.versionField,
            grant.scopeField, grant.scopeValue, grant.writer?.user, grant.verifier.user]))
        const target: NoteTarget = {
            source, resourceId: grant.resourceId, table: grant.table, keyField: grant.keyField, noteField: grant.noteField,
            versionField: grant.versionField, scopeField: grant.scopeField, scopeValue: grant.scopeValue, filters: [],
            writer: review ? { user: "", password: "" } : { ...grant.writer! }, verifier: { ...grant.verifier },
        }
        return { policy, target }
    }

    stamp(sourceId: string) {
        try { return this.resolve(sourceId).policy } catch { return undefined }
    }

    describe(sourceId: string, tables: readonly DatasourceTable[]) {
        try {
            const { target } = this.resolve(sourceId)
            const table = tables.find((item) => item.name === target.table)
            if (table?.kind !== "table") return
            const keys = table.columns.filter((column) => column.primaryKeyPosition)
            if (keys.length !== 1 || keys[0]?.name !== target.keyField || keys[0].nullable !== false ||
                !["int4", "integer"].includes(keys[0].type.toLowerCase())) return
            const column = (name: string) => table.columns.find((item) => item.name === name)
            const version = column(target.versionField)
            if (version?.nullable !== false || !["int4", "integer"].includes(version.type.toLowerCase()) ||
                column(target.noteField)?.type.toLowerCase() !== "text" || column(target.scopeField)?.type.toLowerCase() !== "text") return
            return { table: table.name, keyField: target.keyField, noteField: target.noteField }
        } catch {
            return
        }
    }

    bind(reference: NoteReference, query: WorkspaceQuery, tables: readonly DatasourceTable[]): NoteBinding {
        const allowed = this.describe(query.datasourceId, tables)
        if (!allowed || query.table !== allowed.table || !query.fields.includes(allowed.keyField) ||
            !query.fields.includes(allowed.noteField)) denied()
        const { policy } = this.resolve(query.datasourceId)
        const binding = { ...reference, keyField: allowed.keyField, bindingFingerprint: policy }
        this.authorize(query, binding)
        return binding
    }

    authorize(query: WorkspaceQuery, action: NoteBinding) {
        const { target, policy } = this.resolve(query.datasourceId)
        // A successful mutation must not remove its own target from subsequent status checks.
        if (query.filters.some(({ field }) => field === target.noteField || field === target.versionField)) denied()
        if (action.bindingFingerprint !== policy || action.keyField !== target.keyField || query.table !== target.table ||
            !query.fields.includes(target.keyField) || !query.fields.includes(target.noteField)) denied()
        return { target: { ...target, filters: query.filters }, policy }
    }

    review(sourceId: string, resourceId: string, table: string) {
        const { target } = this.resolve(sourceId, true)
        if (target.resourceId !== resourceId || target.table !== table) denied()
        return target
    }
}
