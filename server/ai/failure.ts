import { ServiceError } from "../errors.js"
import type { ServiceErrorCode } from "../errors.js"

const FAILURES = {
    ai_not_configured: ["invalid_input", "请先在「AI 设置」中配置模型服务。"],
    ai_key_required: ["invalid_input", "请填写 API 密钥。"],
    ai_provider_not_configured: ["invalid_input", "请先保存该提供商的配置，再设为当前使用。"],
    ai_model_not_enabled: ["invalid_input", "所选模型未配置或已停用，请重新选择已启用的模型。"],
    ai_key_endpoint_changed: ["invalid_input", "服务地址已变更，请重新输入该服务的 API 密钥。"],
    ai_authentication_failed: ["upstream_failure", "模型服务拒绝了 API 密钥，请检查密钥是否正确或已过期。"],
    ai_access_denied: ["upstream_failure", "模型服务拒绝访问，请检查密钥权限、模型授权或服务访问限制。"],
    ai_model_unavailable: ["upstream_failure", "找不到模型或接口，请检查服务地址和模型名称。"],
    ai_rate_limited: ["upstream_failure", "模型服务限制了请求，请检查调用额度或稍后重试。"],
    ai_endpoint_blocked: ["forbidden", "实例未允许此模型服务地址，请选择已授权的 HTTPS 服务。"],
    ai_daily_budget_exhausted: ["rate_limited", "今日剩余模型请求或令牌预算不足。请检查实例限额，或在 UTC 次日重试。"],
    ai_usage_unavailable: ["unavailable", "无法核对模型用量，请检查实例存储后再尝试。"],
    ai_timeout: ["upstream_failure", "模型服务响应超时，请稍后重试或检查服务地址。"],
    ai_cancelled: ["upstream_failure", "模型请求已取消，可以重新发起。"],
    ai_request_rejected: ["upstream_failure", "模型服务不接受当前请求，请确认模型支持所需的结构化输出或指定工具调用。"],
    ai_provider_unavailable: ["upstream_failure", "模型服务暂时不可用，请稍后重试。"],
    ai_connection_failed: ["upstream_failure", "无法连接模型服务，请检查服务地址和服务器网络后重试。"],
    ai_endpoint_redirect: ["upstream_failure", "模型服务地址发生重定向，请填写最终接口地址后重试。"],
    ai_context_too_large: ["invalid_input", "本次任务的资料超出可处理的上下文上限。"],
    ai_response_too_large: ["upstream_failure", "模型本次返回的内容超过大小上限。"],
    ai_invalid_response: ["upstream_failure", "模型返回的内容不符合请求的结构，请确认模型支持结构化输出或指定工具调用。"],
    ai_invalid_table_columns: ["upstream_failure", "表格列配置与查询结果不匹配，未应用修改。只能设置当前结果列的表头和布局。"],
    ai_query_fields_unavailable: ["upstream_failure", "模型选用了重复或尚未核实的字段，查询未执行。助手需要重新核对表结构和显示列。"],
    ai_invalid_query_plan: ["upstream_failure", "接口投影与已授权的输出字段不一致，未执行查询。"],
    ai_invalid_workspace: ["upstream_failure", "候选工作台未通过校验，无法预览。请重试或更换模型。"],
    ai_source_scope_changed: ["conflict", "所选数据源或提供给 AI 的范围已变更，请确认数据源后重新生成。"],
    ai_dialogue_unavailable: ["conflict", "无法恢复之前的对话，本次没有执行操作。请核对当前范围并说明要处理的内容。"],
    ai_invalid_reference: ["upstream_failure", "模型未提供可核对的结果引用，请重试。"],
    ai_no_progress: ["upstream_failure", "助手重复读取了已有信息，仍未完成本次任务。已有结果保留，可重新尝试。"],
    ai_duplicate_turn: ["conflict", "相同请求正在处理，请稍候。"],
    ai_invalid_tool_call: ["upstream_failure", "模型选择的工具或参数不可用，本次操作已停止。请重试或更换模型。"],
    ai_tool_budget_exhausted: ["upstream_failure", "本次任务已达到模型请求或工具调用上限。"],
} as const satisfies Record<string, readonly [ServiceErrorCode, string]>

export function aiFailure(reason: keyof typeof FAILURES): ServiceError {
    const [category, message] = FAILURES[reason]
    return new ServiceError(category, message, reason)
}

// Diagnostics may retain the registered explanation, never the exception text,
// provider response, stack, cause or arbitrary service reason.
export function modelFailureDetail(error: unknown) {
    const code = error instanceof ServiceError ? error.reason : undefined
    if (!code || !Object.hasOwn(FAILURES, code)) return
    return { code, reason: FAILURES[code as keyof typeof FAILURES][1] }
}

export function cancellationFailure(signal: AbortSignal): ServiceError {
    const reason: unknown = signal.reason
    return aiFailure(reason instanceof Error && reason.name === "TimeoutError" ? "ai_timeout" : "ai_cancelled")
}

export async function waitForGeneration<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted()
    let abort!: () => void
    const interrupted = new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener("abort", abort, { once: true })
    })
    try {
        const work = Promise.resolve().then(() => {
            signal.throwIfAborted()
            return start()
        })
        const result = await Promise.race([work, interrupted])
        signal.throwIfAborted()
        return result
    } finally {
        signal.removeEventListener("abort", abort)
    }
}
