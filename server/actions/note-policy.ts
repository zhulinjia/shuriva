import { noteOperation } from "../../shared/action-operations.js"
import type { NoteBinding, NoteReference } from "../../shared/schemas/note-action.js"
import type { DatasourceTable } from "../../shared/schemas/datasource-metadata.js"
import { fieldPolicy, tablePolicy, type SourceAccess } from "../../shared/schemas/source-access.js"
import { WORKSPACE_QUERY_FILTER_LIMIT, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { Datasource } from "../datasources/contracts.js"
import type { NoteTarget } from "../datasources/note-contracts.js"
import { recordConditions } from "../datasources/sql/record-conditions.js"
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

// The locked writer must enforce every condition of the saved SELECT itself.
// Updating the note or version must never remove the target from future receipt checks.
function noteConditions(query: WorkspaceQuery, target: NoteTarget): NoteTarget["filters"] {
    try {
        const predicates = recordConditions(query, target.source.engine)
        if (predicates.length > WORKSPACE_QUERY_FILTER_LIMIT) denied()
        return predicates.map(({ field, operator, values }) => {
            const value = values[0]
            if (operator !== "=" || values.length !== 1 || value == null || value === "" ||
                typeof value === "number" && !Number.isFinite(value) ||
                field === target.noteField || field === target.versionField) denied()
            return { field, operator: "eq", value }
        })
    } catch {
        denied()
    }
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
            !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(grant.resourceId) || !grant.verifier?.password ||
            new Set([grant.keyField, grant.versionField, grant.noteField]).size !== 3) denied()
        const keys = new Set(["sourceId", "enabled", "canReadDiff", "revision", "writer", "verifier", "resourceId",
            "table", "noteField", "keyField", "versionField"])
        if (Object.keys(grant).some(key => !keys.has(key))) denied()
        if (this.#pilot.reviewer !== "local-operator" ||
            (!review && (grant.enabled !== true || grant.canReadDiff !== true || !grant.writer?.password))) denied()
        const source = this.#require(id)
        if (source.engine !== "postgresql" || source.id !== id) denied()
        const { host, database, port, schema, user } = source.config
        if (host !== "127.0.0.1" || database !== "shuriva_note_" + grant.resourceId.replaceAll("-", "") ||
            schema !== "public" || !/^[a-f0-9]{32}$/.test(database.slice(13))) denied()
        const policy = this.#storage.fingerprint(JSON.stringify([noteOperation.id, noteOperation.version, id, host, port, database, schema, user,
            grant.revision, grant.resourceId, grant.table, grant.keyField, grant.noteField, grant.versionField,
            grant.writer?.user, grant.verifier.user]))
        const target: NoteTarget = {
            source, resourceId: grant.resourceId, table: grant.table, keyField: grant.keyField, noteField: grant.noteField,
            versionField: grant.versionField, filters: [],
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
                column(target.noteField)?.type.toLowerCase() !== "text") return
            return { table: table.name, keyField: target.keyField, noteField: target.noteField }
        } catch {
            return
        }
    }

    bind(reference: NoteReference, query: WorkspaceQuery, tables: readonly DatasourceTable[], access: SourceAccess | undefined): NoteBinding {
        const allowed = this.describe(query.datasourceId, tables)
        if (!allowed || query.table !== allowed.table || !query.fields.includes(allowed.keyField) ||
            !query.fields.includes(allowed.noteField)) denied()
        const { policy } = this.resolve(query.datasourceId)
        const binding = { ...reference, keyField: allowed.keyField, bindingFingerprint: policy }
        this.authorize(query, binding, access)
        return binding
    }

    authorize(query: WorkspaceQuery, action: NoteBinding, access: SourceAccess | undefined) {
        const { target, policy } = this.resolve(query.datasourceId)
        if (action.bindingFingerprint !== policy || action.keyField !== target.keyField || query.table !== target.table ||
            query.identity !== target.keyField || !query.fields.includes(target.noteField)) denied()
        const filters = noteConditions(query, target)
        const rule = tablePolicy(access, target.table)
        const fields = [...query.fields, target.versionField, ...filters.map(filter => filter.field)]
        if (!fields.every(field => fieldPolicy(rule, field))) denied()
        const stamp = this.#storage.fingerprint(JSON.stringify([policy, rule]))
        return { target: { ...target, filters }, stamp }
    }

    review(sourceId: string, resourceId: string, table: string) {
        const { target } = this.resolve(sourceId, true)
        if (target.resourceId !== resourceId || target.table !== table) denied()
        return target
    }
}
