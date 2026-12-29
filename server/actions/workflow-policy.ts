import { actionOperations, exportOperation, refundOperation } from "../../shared/action-operations.js"
import { resolveQueryTable } from "../datasources/query-binding.js"
import { uuidSchema } from "../../shared/schemas/identifiers.js"
import { fieldPolicy, tablePolicy, type SourceAccess } from "../../shared/schemas/source-access.js"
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
}
export type ExportGrant = Grant & { columns: readonly string[] }
export type RefundGrant = Grant & { resourceId: string; keyField: string }

function allowedExportColumns(grant: ExportGrant, access?: SourceAccess) {
    const rule = tablePolicy(access, grant.table)
    return grant.columns.filter(name => fieldPolicy(rule, name))
}

// An export can be page-based on a keyless file. A label matching a granted column
// is insufficient: every projected value must come directly from that physical column.
export function assertExportProjection(query: WorkspaceQuery, source: Datasource, tables: readonly DatasourceTable[], access?: SourceAccess) {
    const { dataset } = resolveQueryTable(query, tables, source.engine, [], "", access)
    if (!dataset || dataset.dependencies.size !== 1 || !dataset.dependencies.has(query.table)) unavailable()
    for (const name of query.fields) {
        const origin = dataset.origins.get(name)
        if (origin?.table !== query.table || origin.field !== name) unavailable()
    }
}

export type Sandbox = { protocol: "idempotent-refund-status-v1"; serviceId: string; port: number; secret: string; grants(): readonly RefundGrant[] }
export type WorkflowPilot = { exports?(): readonly ExportGrant[]; refunds?: Sandbox; reviewer?: "local-operator" }
type Operation = WorkflowBinding["operation"]
type Reference = Extract<ActionReference, { operation: Operation }>

export function validSandbox(service: Pick<Sandbox, "protocol" | "port" | "serviceId" | "secret">) {
    return service.protocol === "idempotent-refund-status-v1" && uuidSchema.safeParse(service.serviceId).success && Number.isInteger(service.port) && service.port >= 1024 &&
        service.port <= 65535 && typeof service.secret === "string" && /^[A-Za-z0-9_-]{32,128}$/.test(service.secret)
}

function single<G extends Grant>(grants: readonly G[], id: string) {
    const matches = grants.filter((grant) => grant.sourceId === id)
    const grant = matches[0]
    if (matches.length !== 1 || !grant?.table || grant.enabled !== true || !Number.isSafeInteger(grant.revision) || grant.revision < 1) unavailable()
    const keys = "columns" in grant ? ["columns"] : ["keyField", "resourceId"]
    if (Object.keys(grant).some(key => !["sourceId", "table", "enabled", "revision", ...keys].includes(key))) unavailable()
    return grant
}

/** The pilot has one immutable operation mapping per source and kind. No client service configuration. */
export class WorkflowPolicy {
    constructor(private readonly pilot: WorkflowPilot, private readonly requireSource: (id: string) => Datasource,
        private readonly storage: Pick<Storage, "fingerprint">) {}

    private resolve(id: string, operation: Operation) {
        let grant: ExportGrant | RefundGrant
        let endpoint: unknown
        if (operation === exportOperation.id) {
            grant = single(this.pilot.exports?.() ?? [], id)
            if (!Array.isArray(grant.columns) || !grant.columns.length || grant.columns.length > 100 ||
                grant.columns.some((name) => typeof name !== "string" || !name) || new Set(grant.columns).size !== grant.columns.length) unavailable()
        } else if (operation === refundOperation.id) {
            const service = this.pilot.refunds
            if (!service || !validSandbox(service) || this.pilot.reviewer !== "local-operator") unavailable()
            grant = single(service.grants(), id)
            if (!grant.keyField || !uuidSchema.safeParse(grant.resourceId).success || grant.resourceId !== grant.resourceId.toLowerCase()) unavailable()
            endpoint = [service.serviceId, service.port]
        } else unavailable()
        const source = this.requireSource(id)
        if (source.id !== id || isApiEngine(source.engine) || (operation === refundOperation.id && source.engine === "file")) unavailable()
        const stamp = this.storage.fingerprint(JSON.stringify([operation, actionOperations[operation].version, grant, source.id, source.engine, source.config, endpoint]))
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
            if ("columns" in grant) {
                const columns = allowedExportColumns(grant, access).filter(name => visible.has(name))
                if (columns.length) return { table: grant.table, columns, savedOnly: true as const }
                return
            }
            const keys = table.columns.filter(({ primaryKeyPosition }) => primaryKeyPosition)
            const key = keys[0]
            if (!fieldPolicy(tablePolicy(access, grant.table), grant.keyField) || keys.length !== 1 || key?.name !== grant.keyField || key.nullable !== false ||
                !/^(?:integer|int4|int)$/i.test(key.type)) return
            return { table: grant.table, keyField: grant.keyField, sandbox: true as const, savedOnly: true as const }
        } catch { return }
    }

    bind(reference: Reference, query: WorkspaceQuery, tables: readonly DatasourceTable[], access?: SourceAccess): WorkflowBinding {
        const descriptor = this.describe(query.datasourceId, reference.operation, tables, access)
        if (!descriptor || descriptor.table !== query.table) unavailable()
        const { stamp, source } = this.resolve(query.datasourceId, reference.operation)
        if (reference.operation === exportOperation.id) assertExportProjection(query, source, tables, access)
        const binding = reference.operation === exportOperation.id
            ? { ...reference, bindingFingerprint: stamp }
            : { ...reference, bindingFingerprint: stamp, keyField: descriptor.keyField ?? unavailable() }
        this.authorize(query, binding, access)
        return binding
    }

    authorize(query: WorkspaceQuery, action: WorkflowBinding, access?: SourceAccess) {
        const target = this.resolve(query.datasourceId, action.operation)
        const { grant } = target
        if (target.stamp !== action.bindingFingerprint || grant.table !== query.table) unavailable()
        if (!tablePolicy(access, grant.table)) unavailable()
        if ("columns" in grant) {
            const allowed = allowedExportColumns(grant, access)
            if (action.operation !== exportOperation.id || !query.fields.some(name => allowed.includes(name))) unavailable()
        } else if (!fieldPolicy(tablePolicy(access, grant.table), grant.keyField) || action.operation !== refundOperation.id || action.keyField !== grant.keyField ||
            !query.fields.includes(grant.keyField) || query.filters.length >= WORKSPACE_QUERY_FILTER_LIMIT) unavailable()
        return target
    }
}
