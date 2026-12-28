import { randomUUID } from "node:crypto"
import type { FastifyRequest } from "fastify"
import type { AssistantError } from "../../shared/schemas/assistant-turn.js"
import type { DraftPath } from "../../shared/schemas/assistant-trace.js"
import type { SessionService } from "../auth/session.js"
import type { ServiceError } from "../errors.js"
import { readSessionScope, SESSION_COOKIE } from "./request-access.js"

type Trace = Pick<AssistantError, "traceId" | "stage" | "requestId" | "activity" | "dialogueRef"> & { rejected?: DraftPath; attempted?: boolean }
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
    if (["ai_not_configured", "ai_authentication_failed", "ai_provider_not_configured", "ai_key_required",
        "ai_key_endpoint_changed", "ai_model_unavailable", "ai_endpoint_redirect", "ai_access_denied"].includes(code)) return "configure"
    if (code === "ai_request_rejected") return "reselect"
    if (code === "ai_dialogue_unavailable" || code === "ai_sources_restricted" || code === "ai_usage_unavailable") return "none"
    if (code === "ai_source_scope_changed" || code === "workspace_revision_conflict" || code === "ai_binding_unavailable") return "refresh"
    if (stage === "configuration" || code === "ai_provider_revision_conflict" || code === "ai_model_not_enabled") return "reselect"
    if (code === "ai_context_too_large" || code === "ai_tool_budget_exhausted" || code === "ai_response_too_large") return "narrow"
    if (["ai_cancelled", "ai_duplicate_turn", "forbidden", "invalid_input"].includes(code)) return "none"
    return "retry"
}

function proposalFailure(path: DraftPath, attempted: boolean) {
    const part = path.includes("layout") ? "组件布局"
        : path.includes("period") || path.includes("periods") ? "统计时段"
        : path.includes("title") ? "标题"
        : path.includes("version") ? "工作台格式版本"
        : path.includes("fields") ? "查询输出列"
        : path.includes("queryId") ? "组件与查询的关联"
        : path.includes("queries") ? "查询配置"
        : path.includes("components") ? "组件配置"
        : path.includes("operations") || path.includes("editPlan") ? "修改范围" : "工作台配置"
    return part + (attempted ? "自动修正后仍未通过校验" : "未通过校验") + "，未应用修改。可以重试。"
}

export function assistantFailure(request: FastifyRequest, error?: ServiceError): AssistantError | undefined {
    const trace = traces.get(request)
    if (!trace) return
    const code = error?.reason ?? error?.code ?? "assistant_internal"
    const stage = error ? trace.stage : "internal"
    const action = actionFor(stage, code)
    const { rejected, attempted, ...identity } = trace
    request.log.warn({ traceId: trace.traceId, stage, code, action }, "Assistant request failed")
    return {
        ...identity, code, stage, action, retryable: action === "retry",
        error: code === "ai_invalid_workspace" && rejected ? proposalFailure(rejected, !!attempted)
            : stage === "sources" && code === "ai_timeout"
            ? "读取数据源结构超时，请稍后重试。"
            : error?.message ?? "处理请求时发生内部错误，请凭请求编号检查服务日志。",
    }
}
