import { createClientId } from "@/lib/client-id"
import {
    assistantErrorSchema,
    assistantResponseSchema,
    evidenceResponseSchema,
    type AssistantTurn,
} from "@shared/schemas/assistant-turn"
import { api, ApiError } from "./http"

function verifyRequest<T extends { requestId: string }>(result: T, requestId: string) {
    if (result.requestId !== requestId) throw new ApiError(502, "请求已变化，请重新提交。", "invalid_response")
    return result
}

export async function submitAssistantTurn(input: AssistantTurn, signal: AbortSignal) {
    const result = await api("/assistant/turns", {
        method: "POST",
        body: input,
        signal,
        assistant: assistantErrorSchema,
        response: { schema: assistantResponseSchema, message: "助手返回的结果无效，请重新提交。" },
    })
    return verifyRequest(result, input.requestId)
}

export async function fetchEvidencePage(pageRef: string, signal: AbortSignal) {
    const requestId = createClientId()
    const result = await api("/assistant/evidence-page", {
        method: "POST",
        body: { requestId, pageRef },
        signal,
        assistant: assistantErrorSchema,
        response: { schema: evidenceResponseSchema, message: "无法读取结果，请重新提问。" },
    })
    return verifyRequest(result, requestId).block
}
