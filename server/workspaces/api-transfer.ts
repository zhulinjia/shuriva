import { getWorkspacePrimaryKey } from "../../shared/datasource-metadata.js"
import {
    apiRecordRequestSchema, apiRecordsSchema, apiTransferSchema, type ApiPrepare, type ApiRecordRequest, type ApiRecords,
} from "../../shared/schemas/api-action.js"
import { apiScalarSchema, type ApiInput, type ApiValues } from "../../shared/schemas/api-source.js"
import { isApiEngine, type DatasourceEngine } from "../../shared/schemas/datasource.js"
import { fieldPolicy, tablePolicy, type SourceAccess } from "../../shared/schemas/source-access.js"
import { isSelectableRowKey, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { StoredWorkspace } from "../../shared/schemas/workspace-response.js"
import { canTransferFrom } from "../../shared/workspace-api-transfer.js"
import { singleResultIssue } from "../../shared/api-result.js"
import { resolveQueryTable } from "../datasources/query-binding.js"
import { isRowsMetadataComplete, type ReadActionCatalog } from "../actions/read-catalog.js"
import { effectiveAccess } from "../datasources/access-policy.js"
import type { QueryRow, TableInfo } from "../datasources/contracts.js"
import { datasourceFieldType } from "../datasources/field-capabilities.js"
import type { DatasourceService } from "../datasources/service.js"
import { ServiceError } from "../errors.js"
import type { Storage } from "../storage.js"
import { assertReadEnabled } from "./bindings.js"
import { getWorkspaceComponentBinding, validateWorkspaceComponentBinding } from "./runtime-validation.js"

const lifetime = 5 * 60_000
type FieldType = ApiInput["type"]
type RecordComponent = Extract<StoredWorkspace["document"]["components"][number], { type: "table" | "detail" }>

function deny(): never {
    throw new ServiceError("forbidden", "请选择已授权且可唯一标识记录的独立表格或详情，并检查字段传递权限。")
}

function changed(): never {
    throw new ServiceError("conflict", "记录、权限或工作台已变化，或选择已过期，请重新选择。")
}

function validScalar(value: unknown, type: FieldType) {
    if (value === null) return true
    if (!apiScalarSchema.safeParse(value).success) return false
    if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) return false
    return type === "integer" ? Number.isSafeInteger(value) : typeof value === type
}

function eligibleFields(rows: QueryRow[], types: ReadonlyMap<string, FieldType>, key: string) {
    const fields = [...types].filter(([name, type]) => rows.every(row =>
        Object.hasOwn(row, name) && validScalar(row[name], type))).map(([name]) => name)
    if (!fields.includes(key) || rows.length > 200) deny()
    const seen = new Set<string | number>()
    for (const row of rows) {
        const id = row[key]
        if (!isSelectableRowKey(id) || id === "" || seen.has(id)) deny()
        seen.add(id)
    }
    return fields
}

export class ApiTransfers {
    constructor(private readonly storage: Storage, private readonly sources: DatasourceService,
        private readonly workspace: (id: string) => StoredWorkspace, private readonly catalog: ReadActionCatalog) {}

    private sign(...parts: unknown[]) {
        return this.storage.fingerprint(JSON.stringify(["api-transfer/v1", ...parts]))
    }

    // Bind only visible scalar outputs authorized for transfer, including a usable row identity.
    private transferFields(item: RecordComponent, query: WorkspaceQuery, table: TableInfo,
        engine: DatasourceEngine, access: SourceAccess | undefined) {
        const visible = query.fields.filter(field => {
            if (item.transforms?.some(script => script.target === field)) return false
            if (Object.hasOwn(Object.prototype, field) || field === "prototype") return false
            if (item.type === "detail") return !item.sections || item.sections.some(s => s.fields.some(f => f.field === field))
            return !item.columns?.some(column => column.field === field && column.hidden)
        })
        const types = new Map<string, FieldType>()
        let identity: string | undefined
        if (isApiEngine(engine)) {
            const { dataset } = resolveQueryTable(query, [table], engine, [], "", access)
            if (!dataset.streamable || dataset.inspection?.predicate || query.offset || query.filters.length ||
                dataset.order.length || query.orderBy || query.fields.some(name => dataset.origins.get(name)?.field !== name)) deny()
            const read = this.sources.api.transferFields(query.datasourceId, query.table)
            if (!read) deny()
            identity = read.identity
            for (const name of visible) {
                const field = read.fields.find(f => f.key === name)
                if (field) types.set(name, field.type)
            }
        } else {
            identity = getWorkspacePrimaryKey(table)?.name
            const policy = tablePolicy(access, query.table)
            for (const name of visible) {
                const field = fieldPolicy(policy, name)
                if (!field) continue
                const column = table.columns.find(c => c.name === name)
                const type = column && datasourceFieldType(column.type, engine)
                if (type && type !== "date") types.set(name, type === "text" ? "string" : type)
            }
        }
        if (!identity || !types.has(identity)) deny()
        return { identity, types }
    }

    private async read(request: ApiRecordRequest, session: string, signal: AbortSignal, ref?: string) {
        signal.throwIfAborted()
        if (!session) deny()
        assertReadEnabled(this.catalog, false)
        const { workspaceId, revision, componentId, actionId, params } = request
        const saved = this.workspace(workspaceId)
        const { document } = saved
        if (saved.id !== workspaceId || saved.revision !== revision) changed()
        if (!canTransferFrom(document, componentId)) deny()
        const binding = document.apiActions?.find(item => item.id === actionId)
        if (!binding) deny()
        const target = this.sources.api.describe(binding.datasourceId)
        const action = target.apiActions?.find(op => op.operationId === binding.operationId && op.revision === binding.revision)
        if (!action) changed()
        const item = document.components.find(c => c.id === componentId)
        if (item?.type !== "table" && item?.type !== "detail") deny()
        const component = getWorkspaceComponentBinding(document, componentId)
        const { query } = component
        const id = query.datasourceId
        const source = this.sources.getPublic(id)
        if (!source || source.engine === "file" || !query.api && params !== undefined) deny()
        if (request.checkOnly && (!query.api || params !== undefined || ref)) deny()
        const schema = await this.sources.describe(id, signal)
        const table = schema.tables.find(t => t.name === query.table)
        if (!table || !isRowsMetadataComplete(schema.warnings.map(w => w.code))) deny()
        const access = effectiveAccess(schema.preferences.access, schema.tables)
        validateWorkspaceComponentBinding(component, new Map([[id, {
            engine: source.engine, tables: schema.tables, primaryKeyTables: schema.tables, access,
        }]]))
        const { identity, types } = this.transferFields(item, query, table, source.engine, access)
        const metadata = schema.preferences.revision
        const destination = target.preferences.revision
        const scope = this.sign("scope", session, request, binding, destination, query, metadata, schema.fileRevision,
            identity, [...types])
        // Verify the request envelope before re-reading even a read-only upstream endpoint.
        const parts = ref?.split(".")
        const expires = parts ? Number(parts[0]) : Date.now() + lifetime
        if (parts && (parts.length !== 3 || !Number.isSafeInteger(expires) || parts[2] !== this.sign("ref", scope, expires, parts[1]))) changed()
        const assertCurrent = () => {
            assertReadEnabled(this.catalog, false)
            if (Date.now() >= expires || this.workspace(workspaceId).revision !== revision ||
                !this.sources.isScopeCurrent(id, metadata, schema.fileRevision) ||
                !this.sources.isScopeCurrent(binding.datasourceId, destination)) changed()
        }
        assertCurrent()
        // The picker can check the saved SQL and permissions without submitting any inputs or reading records.
        if (request.checkOnly) return {
            records: apiRecordsSchema.parse({ sourceName: source.name, fields: [], types: {}, rows: [] }),
            types, action, assertCurrent, expiresAt: expires,
        }
        let rows: QueryRow[]
        if (query.api) {
            const page = await this.sources.api.read({ ...query, fields: [...types.keys()] }, params ?? { inputs: {} },
                false, scope, signal)
            if (page.partial || page.truncated) deny()
            if (item.type === "detail" && (!table.api || singleResultIssue(page, table.api))) deny()
            rows = page.rows
        } else {
            rows = await this.sources.execute(query, "rows", { signal, prepared: { id, schema }, period: component.period })
        }
        signal.throwIfAborted()
        assertCurrent()
        // Check uniqueness across the full upstream batch before exposing only the requested candidates.
        const fields = eligibleFields(rows, types, identity)
        const limit = item.type === "detail" ? 1 : Math.min(query.limit, params?.size ?? query.limit)
        const records = apiRecordsSchema.parse({
            sourceName: source.name, fields, types: Object.fromEntries(fields.map(name => [name, types.get(name)])),
            rows: rows.slice(0, limit).map(row => {
                const values = Object.fromEntries(fields.map(name => [name, row[name]]))
                const key = this.sign("row", scope, values)
                return { rowRef: [expires, key, this.sign("ref", scope, expires, key)].join("."), values }
            }),
        })
        return { records, types, action, assertCurrent, expiresAt: expires }
    }

    async rows(input: ApiRecordRequest, session: string, signal: AbortSignal): Promise<ApiRecords> {
        const parsed = apiRecordRequestSchema.safeParse(input)
        if (!parsed.success) deny()
        return (await this.read(parsed.data, session, signal)).records
    }

    async resolve(input: ApiPrepare, session: string, signal: AbortSignal) {
        const { workspaceId, revision, actionId } = input
        if (input.transfer === undefined) return { inputs: input.inputs, proof: "", assertCurrent: () => {} }
        const parsed = apiTransferSchema.safeParse(input.transfer)
        if (!parsed.success) deny()
        const { componentId, params, rowRef, mappings } = parsed.data
        const request = { componentId, params, workspaceId, revision, actionId }
        const { records, types, action, assertCurrent, expiresAt } = await this.read(request, session, signal, rowRef)
        const selected = records.rows.find(row => row.rowRef === rowRef)
        if (!selected) changed()
        const inputs: ApiValues = { ...input.inputs }
        for (const mapping of mappings) {
            const target = action.inputs.find(i => i.key === mapping.input)
            if (!target || target.list || target.type !== types.get(mapping.field) ||
                !Object.hasOwn(selected.values, mapping.field) || Object.hasOwn(inputs, mapping.input)) deny()
            const value = selected.values[mapping.field]!
            if (value === null && target.required || target.choices && !target.choices.includes(String(value))) deny()
            inputs[mapping.input] = value
        }
        const proof = this.sign("proof", rowRef, mappings, Object.keys(input.inputs).sort().map(k => [k, input.inputs[k]]))
        return { inputs, proof, assertCurrent, expiresAt }
    }
}
