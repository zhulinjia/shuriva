import { uuidSchema } from "../../shared/schemas/identifiers.js"
import { canRead, fieldPolicy, tablePolicy, type SourceAccess } from "../../shared/schemas/source-access.js"
import type { ActionReference, WorkflowBinding } from "../../shared/schemas/action-binding.js"
import type { DatasourceTable } from "../../shared/schemas/datasource-metadata.js"
import type { ExportRequest, RefundRequest } from "../../shared/schemas/workflow.js"
import { WORKSPACE_QUERY_FILTER_LIMIT, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import type { Datasource } from "../datasources/contracts.js"
import type { Storage } from "../storage.js"
import { unavailable, type ActionCaller } from "./bindings.js"

export type ActionLocation = { id: string; actionId: string }
export type PageReader = (location: ActionLocation, input: ExportRequest, caller: ActionCaller) => Promise<{
    sourceId: string; sourceName: string; table: string; columns: string[]
    rows: Record<string, string | number | boolean | null>[]; stamp: string; snapshot?: string
}>
export type RefundReader = (location: ActionLocation, input: RefundRequest, caller: ActionCaller, purpose: "page" | "status") => Promise<{
    sourceId: string; sourceName: string; table: string; keyField: string; resourceId: string
    stamp: string; snapshot: string; assertCurrent(): void
}>
type Grant = {
    sourceId: string
    table: string
    enabled: boolean
    revision: number
    scope: "all" | { field: string; value: string | number | boolean }
}
export type ExportGrant = Grant & { columns: readonly string[] }
export type RefundGrant = Grant & { resourceId: string; keyField: string }

function allowedExportColumns(grant: ExportGrant, access?: SourceAccess) {
    const rule = tablePolicy(access, grant.table)
    if (rule?.export === false || !canRead(rule)) return []
    if (grant.scope !== "all") {
        const key = fieldPolicy(rule, grant.scope.field)
        if (!canRead(rule, key) || key?.mask || key?.filter === false) return []
    }
    return grant.columns.filter(name => {
        const col = fieldPolicy(rule, name)
        return canRead(rule, col) && !col?.mask && col?.export !== false
    })
}

export type Sandbox = { protocol: "idempotent-refund-status-v1"; serviceId: string; port: number; secret: string; grants(): readonly RefundGrant[] }
export type WorkflowPilot = { exports?(): readonly ExportGrant[]; refunds?: Sandbox; reviewer?: "local-operator" }
type Operation = WorkflowBinding["operation"]
type Reference = Exclude<ActionReference, { operation: "support.note.update" }>

export function validSandbox(service: Pick<Sandbox, "protocol" | "port" | "serviceId" | "secret">) {
    return service.protocol === "idempotent-refund-status-v1" && uuidSchema.safeParse(service.serviceId).success && Number.isInteger(service.port) && service.port >= 1024 &&
        service.port <= 65535 && typeof service.secret === "string" && /^[A-Za-z0-9_-]{32,128}$/.test(service.secret)
}

function single<G extends Grant>(grants: readonly G[], id: string) {
    const matches = grants.filter((grant) => grant.sourceId === id)
    const grant = matches[0]
    if (matches.length !== 1 || !grant?.table || grant.enabled !== true || !Number.isSafeInteger(grant.revision) || grant.revision < 1) unavailable()
    if (grant.scope !== "all" && (!grant.scope?.field || !["number", "boolean", "string"].includes(typeof grant.scope.value) ||
        grant.scope.value === "" || (typeof grant.scope.value === "number" && !Number.isFinite(grant.scope.value)))) unavailable()
    return grant
}

/** The pilot has one immutable operation mapping per source and kind. No client service configuration. */
export class WorkflowPolicy {
    constructor(private readonly pilot: WorkflowPilot, private readonly requireSource: (id: string) => Datasource,
        private readonly storage: Pick<Storage, "fingerprint">) {}

    private resolve(id: string, operation: Operation) {
        let grant: ExportGrant | RefundGrant
        let endpoint: unknown
        if (operation === "file.export") {
            grant = single(this.pilot.exports?.() ?? [], id)
            if (!Array.isArray(grant.columns) || !grant.columns.length || grant.columns.length > 100 ||
                grant.columns.some((name) => typeof name !== "string" || !name) || new Set(grant.columns).size !== grant.columns.length) unavailable()
        } else {
            const service = this.pilot.refunds
            if (!service || !validSandbox(service) || this.pilot.reviewer !== "local-operator") unavailable()
            grant = single(service.grants(), id)
            if (!grant.keyField || !uuidSchema.safeParse(grant.resourceId).success || grant.resourceId !== grant.resourceId.toLowerCase()) unavailable()
            endpoint = [service.serviceId, service.port]
        }
        const source = this.requireSource(id)
        if (source.id !== id || isApiEngine(source.engine) || (operation === "refund.request" && source.engine === "file")) unavailable()
        const stamp = this.storage.fingerprint(JSON.stringify([operation, 1, grant, source.id, source.engine, source.config, endpoint]))
        return { grant, source, stamp }
    }

    stamp(id: string, operation: Operation) {
        try { return this.resolve(id, operation).stamp } catch { return undefined }
    }

    describe(id: string, operation: Operation, tables: readonly DatasourceTable[], access?: SourceAccess) {
        try {
            const { grant } = this.resolve(id, operation)
            const table = tables.find((item) => item.name === grant.table && item.kind === "table")
            if (!table) return
            const visible = new Set(table.columns.map(({ name }) => name))
            if (grant.scope !== "all" && !visible.has(grant.scope.field)) return
            const scope = grant.scope === "all" ? {} : { scopeField: grant.scope.field }
            if ("columns" in grant) {
                const columns = allowedExportColumns(grant, access).filter(name => visible.has(name))
                if (columns.length) return { ...scope, table: grant.table, columns, savedOnly: true as const }
                return
            }
            const keys = table.columns.filter(({ primaryKeyPosition }) => primaryKeyPosition)
            const key = keys[0]
            if (keys.length !== 1 || key?.name !== grant.keyField || key.nullable !== false ||
                !/^(?:integer|int4|int)$/i.test(key.type)) return
            return { ...scope, table: grant.table, keyField: grant.keyField, sandbox: true as const, savedOnly: true as const }
        } catch { return }
    }

    bind(reference: Reference, query: WorkspaceQuery, tables: readonly DatasourceTable[]): WorkflowBinding {
        const descriptor = this.describe(query.datasourceId, reference.operation, tables)
        if (!descriptor || descriptor.table !== query.table) unavailable()
        const { stamp } = this.resolve(query.datasourceId, reference.operation)
        const binding = reference.operation === "file.export"
            ? { ...reference, bindingFingerprint: stamp }
            : { ...reference, bindingFingerprint: stamp, keyField: "keyField" in descriptor ? descriptor.keyField : unavailable() }
        this.authorize(query, binding)
        return binding
    }

    authorize(query: WorkspaceQuery, action: WorkflowBinding, access?: SourceAccess) {
        const target = this.resolve(query.datasourceId, action.operation)
        const { grant } = target
        if (target.stamp !== action.bindingFingerprint || grant.table !== query.table) unavailable()
        if (grant.scope !== "all") {
            const scope = grant.scope
            if (!query.fields.includes(scope.field) ||
                !query.filters.some((f) => f.field === scope.field && f.operator === "eq" && f.value === scope.value)) unavailable()
        }
        if ("columns" in grant) {
            const allowed = allowedExportColumns(grant, access)
            if (action.operation !== "file.export" || !query.fields.some(name => allowed.includes(name))) unavailable()
        } else if (action.operation !== "refund.request" || action.keyField !== grant.keyField ||
            !query.fields.includes(grant.keyField) || query.filters.length >= WORKSPACE_QUERY_FILTER_LIMIT) unavailable()
        return target
    }
}
