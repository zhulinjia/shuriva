import { apiComponentRequestSchema, apiPageResultSchema, type ApiComponentRequest } from "@shared/schemas/api-workspace"
import { draftLogHeaders } from "./draft-log"
import { api } from "./http"

export function readApiComponent(request: ApiComponentRequest, signal: AbortSignal, draft?: string) {
    return api("/workspaces/api/read", {
        method: "POST", body: apiComponentRequestSchema.parse(request), signal, headers: draftLogHeaders(draft),
        response: { schema: apiPageResultSchema, message: "接口返回格式错误，请检查配置。" },
    })
}
