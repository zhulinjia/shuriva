import { apiComponentRequestSchema, apiPageResultSchema, type ApiComponentRequest } from "@shared/schemas/api-workspace"
import { api } from "./http"

export function readApiComponent(request: ApiComponentRequest, signal: AbortSignal) {
    return api("/workspaces/api/read", {
        method: "POST", body: apiComponentRequestSchema.parse(request), signal,
        response: { schema: apiPageResultSchema, message: "接口返回格式错误，请检查配置。" },
    })
}
