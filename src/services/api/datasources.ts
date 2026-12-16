import { publicDatasourceSchema, datasourceDeletionSchema, datasourceListSchema, type CreateDatasourceInput } from "@shared/schemas/datasource"
import { datasourcePreferencesSchema, datasourceSchemaResponse, type DatasourcePreferences } from "@shared/schemas/datasource-metadata"
import { descriptionBatchResultSchema, type DescriptionBatchRequest } from "@shared/schemas/source-descriptions"
import { api } from "./http"

const sourceResponse = { schema: publicDatasourceSchema, message: "服务端返回了无效的数据源。" }
const sourcesResponse = { schema: datasourceListSchema, message: "服务端返回了无效的数据源目录。" }
const preferencesResponse = { schema: datasourcePreferencesSchema, message: "服务端返回了无效的数据源说明。" }

const schemaResponse = { schema: datasourceSchemaResponse, message: "服务端返回了无效的数据源结构。" }

export const createDatabaseSource = (input: CreateDatasourceInput, key: string) =>
    api("/datasources", { method: "POST", body: input, headers: { "Idempotency-Key": key }, response: sourceResponse })
export const getSources = () => api("/datasources", { response: sourcesResponse })
export const fillSourceDescriptions = (id: string, body: DescriptionBatchRequest, signal: AbortSignal) =>
    api(`/datasources/${encodeURIComponent(id)}/descriptions`, {
        method: "POST", body, signal,
        response: { schema: descriptionBatchResultSchema, message: "说明补全结果无法读取，请刷新核对。" },
    })
export const deleteDatasource = (id: string) =>
    api(`/datasources/${encodeURIComponent(id)}`, {
        method: "DELETE", response: { schema: datasourceDeletionSchema, message: "无法确认数据源是否已删除。" },
    })
export const getDatasourceSchema = (id: string, signal?: AbortSignal) =>
    api(`/datasources/${encodeURIComponent(id)}/schema`, { signal, response: schemaResponse })
export const saveDatasourceMetadata = (id: string, input: DatasourcePreferences) =>
    api(`/datasources/${encodeURIComponent(id)}/metadata`, { method: "PUT", body: input, response: preferencesResponse })

export const rebindSqlitePath = (id: string, path: string) =>
    api(`/datasources/${encodeURIComponent(id)}/sqlite-path`, { method: "PUT", body: { path }, response: sourceResponse })
