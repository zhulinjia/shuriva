import {
    apiEditSchema, apiImportResultSchema, apiImportSchema, apiSavedSchema, apiSettingsSchema, apiTestResultSchema,
    apiTestSchema, apiGraphqlImportSchema, apiGraphqlResultSchema, type ApiEdit, type ApiValues, type ApiGraphqlImport,
} from "@shared/schemas/api-source"
import { api } from "./http"

const settings = (id: string) => "/datasources/" + encodeURIComponent(id) + "/api"

export function getApiSettings(id: string, signal: AbortSignal) {
    return api(settings(id), { signal, response: { schema: apiSettingsSchema, message: "接口配置格式错误，请核对服务端版本。" } })
}

export function saveApiSource(edit: ApiEdit, key: string, id?: string) {
    return api(id ? settings(id) : "/datasources/api", {
        method: id ? "PUT" : "POST", body: apiEditSchema.parse(edit), headers: id ? undefined : { "Idempotency-Key": key },
        response: { schema: apiSavedSchema, message: "保存结果未知，请刷新列表核对。" },
    })
}

export function importApi(format: "curl" | "openapi", text: string) {
    return api("/datasources/api/import", {
        method: "POST", body: apiImportSchema.parse({ format, text }),
        response: { schema: apiImportResultSchema, message: "无法读取导入结果。" },
    })
}

export function discoverGraphql(request: ApiGraphqlImport) {
    return api("/datasources/api/graphql", {
        method: "POST", body: apiGraphqlImportSchema.parse(request),
        response: { schema: apiGraphqlResultSchema, message: "无法读取 GraphQL 结构。" },
    })
}

export function testApiSource(edit: ApiEdit, operationId: string, values: ApiValues, id?: string) {
    return api("/datasources/api/test", {
        method: "POST", body: apiTestSchema.parse({ ...edit, id, operationId, values, confirmed: true }),
        response: { schema: apiTestResultSchema, message: "未能获取响应结构。" },
    })
}
