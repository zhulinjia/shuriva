import { randomUUID } from "node:crypto"
import type { FastifyRequest } from "fastify"
import type { AssistantError } from "../../shared/schemas/assistant-turn.js"
import type { SessionService } from "../auth/session.js"
import type { ServiceError } from "../errors.js"
import { readSessionScope, SESSION_COOKIE } from "./request-access.js"

type Trace = Pick<AssistantError, "traceId" | "stage" | "requestId">
const traces = new WeakMap<FastifyRequest, Trace>()

export function startAssistantRequest(request: FastifyRequest, sessions: SessionService) {
    const trace: Trace = { traceId: randomUUID(), stage: "input" }
    traces.set(request, trace)
    return {
        trace,
        session: readSessionScope(request) ?? "",
        authenticated: () => sessions.isAuthenticated(request.cookies[SESSION_COOKIE]),
    }
}

function actionFor(stage: Trace["stage"], code: string): AssistantError["action"] {
    if (code === "unauthorized") return "login"
    if (code === "ai_endpoint_blocked" || code === "ai_daily_budget_exhausted") return "none"
    if (["ai_not_configured", "ai_authentication_failed", "ai_provider_not_configured"].includes(code)) return "configure"
    if (code === "ai_source_scope_changed" || code === "workspace_revision_conflict" || code === "ai_binding_unavailable") return "refresh"
    if (stage === "configuration" || code === "ai_provider_revision_conflict" || code === "ai_model_not_enabled") return "reselect"
    if (code === "ai_context_too_large" || code === "ai_tool_budget_exhausted") return "narrow"
    if (["ai_cancelled", "ai_duplicate_turn", "forbidden", "invalid_input"].includes(code)) return "none"
    return "retry"
}

export function assistantFailure(request: FastifyRequest, error?: ServiceError): AssistantError | undefined {
    const trace = traces.get(request)
    if (!trace) return
    const code = error?.reason ?? error?.code ?? "assistant_internal"
    const stage = error ? trace.stage : "internal"
    const action = actionFor(stage, code)
    request.log.warn({ traceId: trace.traceId, stage, code, action }, "Assistant request failed")
    return {
        ...trace, code, stage, action, retryable: action === "retry",
        error: stage === "sources" && code === "ai_timeout"
            ? "读取数据源结构超时，请稍后重试。"
            : error?.message ?? "处理请求时发生内部错误，请凭请求编号检查服务日志。",
    }
}
