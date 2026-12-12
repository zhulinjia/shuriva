import { publicDatasourceSchema, datasourceListSchema, type CreateDatasourceInput } from "@shared/schemas/datasource"
import { datasourcePreferencesSchema, datasourceSchemaResponse, type DatasourcePreferences } from "@shared/schemas/datasource-metadata"
import { api } from "./http"

const sourceResponse = { schema: publicDatasourceSchema, message: "服务端返回了无效的数据源。" }
const sourcesResponse = { schema: datasourceListSchema, message: "服务端返回了无效的数据源目录。" }
const preferencesResponse = { schema: datasourcePreferencesSchema, message: "服务端返回了无效的数据源说明。" }

const schemaResponse = { schema: datasourceSchemaResponse, message: "服务端返回了无效的数据源结构。" }

export const createDatabaseSource = (input: CreateDatasourceInput, key: string) =>
    api("/datasources", { method: "POST", body: input, headers: { "Idempotency-Key": key }, response: sourceResponse })
export const getSources = () => api("/datasources", { response: sourcesResponse })
export const getDatasourceSchema = (id: string, signal?: AbortSignal) =>
    api(`/datasources/${encodeURIComponent(id)}/schema`, { signal, response: schemaResponse })
export const saveDatasourceMetadata = (id: string, input: DatasourcePreferences) =>
    api(`/datasources/${encodeURIComponent(id)}/metadata`, { method: "PUT", body: input, response: preferencesResponse })

export const rebindSqlitePath = (id: string, path: string) =>
    api(`/datasources/${encodeURIComponent(id)}/sqlite-path`, { method: "PUT", body: { path }, response: sourceResponse })
