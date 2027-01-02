import {
    apiGraphqlResultSchema, apiImportResultSchema, apiTestResultSchema, type ApiEdit,
    type ApiGraphqlImport, type ApiOperation, type ApiReadParams, type ApiSource, type ApiValues,
} from "../../../shared/schemas/api-source.js"
import type { ApiPageResult } from "../../../shared/schemas/api-workspace.js"
import type { WorkspaceQuery } from "../../../shared/schemas/workspace-query.js"
import type { DatasourceSchema } from "../../../shared/schemas/datasource-metadata.js"
import { emptyDatasourcePreferences } from "../../../shared/datasource-metadata.js"
import type { CreateOperation } from "../../create-operation.js"
import { ServiceError } from "../../errors.js"
import type { ApiStore } from "./store.js"
import { capabilities, invalid, parameters, validateInputs } from "./parameters.js"
import { checkResponse, graphqlData, inferStructure, projectResponse, upstream } from "./result.js"
import { fromIntrospection, graphqlRequest, importGraphql, introspectionRequest, validateGraphql } from "./graphql.js"
import { importRest, restRequest, validateRest } from "./rest.js"
import { ApiTransport } from "./transport.js"
import { ApiReads } from "./reads.js"
import { ApiPageLoader } from "./page-loader.js"
import { isDeepStrictEqual } from "node:util"

const sqlTypes = { string: "TEXT", boolean: "BOOLEAN", integer: "INTEGER", number: "DOUBLE", date: "DATE", datetime: "DATETIME" } as const

function validate(source: ApiSource) {
    if (source.engine === "rest" && source.schema) invalid("REST 来源不接受 GraphQL Schema。")
    if (source.engine === "graphql") validateGraphql(source.schema ?? "", source.operations)
    for (const op of source.operations) {
        validateInputs(op)
        if (source.engine === "rest") validateRest(op)
    }
}

export class ApiService {
    readonly #reads = new ApiReads()
    readonly pages: ApiPageLoader
    constructor(private readonly store: ApiStore, private readonly transport = new ApiTransport()) {
        this.pages = new ApiPageLoader(store, this.send.bind(this))
    }

    settings(id: string) {
        return this.store.settings(id)
    }

    transferFields(id: string, operationId: string) {
        const { source } = this.store.load(id)
        const read = source.operations.find(o => o.id === operationId && o.enabled && o.kind === "read")
        if (!read) return
        const fields = read.fields.map(({ key, type }) => ({ key, type }))
        return { identity: read.identity, fields }
    }

    close() {
        this.transport.close()
        this.#reads.clear()
        return this.pages.close()
    }

    read(query: WorkspaceQuery, params: ApiReadParams, automatic: boolean, scope: string, signal: AbortSignal): Promise<ApiPageResult> {
        return this.#reads.read(this.store, this.send.bind(this), query, params, automatic, scope, signal)
    }

    save(edit: ApiEdit, id?: string, receipt?: CreateOperation) {
        const saved = this.store.save(edit, validate, id, receipt)
        if (id) this.pages.prune(() => true, id)
        return saved
    }

    import(format: "curl" | "openapi", text: string) {
        try { return apiImportResultSchema.parse(importRest(format, text)) }
        catch (error) {
            if (error instanceof ServiceError) throw error
            return invalid("无法解析接口，请检查文档结构和请求格式。")
        }
    }

    describe(id: string): DatasourceSchema {
        const { source, revisions, revision } = this.store.load(id)
        const ops = source.operations.filter(op => op.kind === "read" && op.enabled)
        const tables = ops.map(op => ({
            name: op.id, description: [op.name, op.description].filter(Boolean).join(" · ").slice(0, 1500),
            api: capabilities(op, revisions[op.id]!), apiAiFields: op.ai ? op.fields.filter(f => f.ai !== false).map(f => f.key) : [],
            columns: op.fields.map(f => ({ name: f.key, description: f.label, nullable: !!f.nullable,
                type: sqlTypes[f.format ?? f.type] })),
        }))
        const apiActions = source.operations.filter(op => op.kind === "write" && op.enabled).map(op => ({
            operationId: op.id, name: op.name, description: op.description, revision: revisions[op.id]!,
            inputs: capabilities(op, revisions[op.id]!).inputs, ai: op.ai,
        }))
        return { tables, apiActions, warnings: [], preferences: { ...emptyDatasourcePreferences(), revision, access: {
            version: 3, tables: ops.map(op => ({
                name: op.id, columns: op.fields.map(field => ({ name: field.key, allowAiValues: false, permissionOrigin: "user" as const })),
            })),
        } } }
    }

    async discover({ source, mode, revision, id, confirmed }: ApiGraphqlImport, signal: AbortSignal) {
        if (source.engine !== "graphql") return invalid("请选择 GraphQL 来源。")
        let schema = source.schema
        if (mode === "introspection") {
            if (!confirmed || !source.endpoint) return invalid("请确认允许读取接口结构。")
            const { source: resolved } = this.store.resolve({ source: { ...source, name: source.name || "GraphQL" }, revision }, id)
            const response = await this.transport.request(id ?? "test", resolved.endpoint, resolved.auth, introspectionRequest(), signal)
            if (id && this.store.load(id).revision !== revision) throw new ServiceError("conflict", "接口已变更，请重试。")
            if (response.status !== 200) return upstream("无法读取结构，请检查权限或手动提供 SDL。")
            schema = fromIntrospection(response.body)
        }
        try {
            const result = apiGraphqlResultSchema.parse(importGraphql(schema ?? ""))
            if (Buffer.byteLength(JSON.stringify(result)) > 950_000) return invalid("结构较大，请上传精简后的 SDL。")
            return result
        } catch (error) {
            if (error instanceof ServiceError) throw error
            return invalid("GraphQL 结构不受支持，请检查 SDL。")
        }
    }

    private async send(id: string, source: ApiSource, op: ApiOperation, values: ApiValues, signal?: AbortSignal,
        fields?: string[], idempotencyKey?: string) {
        const request = source.engine === "graphql" ? graphqlRequest(source.schema!, op, values, fields) : restRequest(op, values)
        const { status, body } = await this.transport.request(id, source.endpoint, source.auth, { ...request, idempotencyKey }, signal)
        const response = source.engine === "graphql" ? graphqlData(body, op) : { data: body, partial: false }
        checkResponse(op, status, response.data)
        return response
    }

    async test({ id, operationId, values, source, revision }: ApiEdit & {
        id?: string; operationId: string; values: ApiValues
    }, signal: AbortSignal) {
        const resolved = this.store.resolve({ source, revision }, id)
        validate(resolved.source)
        const op = resolved.source.operations.find(o => o.id === operationId)
        if (!op || op.kind !== "read") return invalid("只能主动测试已确认只读的接口。")
        if (resolved.prior) {
            const saved = resolved.prior.source
            const original = saved.operations.find(item => item.id === operationId)
            if (!original || original.kind !== "read" || !isDeepStrictEqual(original, op) ||
                saved.endpoint !== resolved.source.endpoint || saved.schema !== source.schema ||
                !isDeepStrictEqual(saved.auth, resolved.source.auth)) {
                return invalid("请先保存要测试的只读接口，再核对参数进行测试。")
            }
        }
        const { data, partial } = await this.send(id ?? "test", resolved.source, op, parameters(op, { inputs: values }), signal)
        if (id && this.store.load(id).revision !== revision) throw new ServiceError("conflict", "接口已变更，请重试。")
        const temporal = op.fields.filter(field => field.format).map(field => field.key)
        if (temporal.length) projectResponse(op, data, temporal)
        return apiTestResultSchema.parse({ ...inferStructure(data, op.result, resolved.source.engine === "rest"), partial })
    }
}
