import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { ServiceError } from "../errors.js"
import type { Turn } from "./turn-loop.js"

// Only rejected model output and per-turn limits are recoverable. In particular,
// never convert stale evidence, authorization, cancellation or storage errors.
function rejectedBinding(turn?: Turn) {
    const path = turn?.lastRejection()?.[0]?.path
    if (!path) return
    if (path[0] === "components" && path.at(-1) === "field") return "统计卡引用的字段不在查询结果中，未能唯一匹配统计值。"
    if (path.includes("queryId")) return "组件引用的查询不存在或与当前组件不匹配。"
    if (path.includes("valueFormat")) return "显示格式与统计结果的类型不匹配。"
    if (path.includes("period") || path.includes("range")) return "统计时段与可用的日期字段不匹配。"
    if (path.includes("defaultValue")) return "筛选框的初始值无效，请检查字段类型和允许的取值。"
    if (path.includes("filters") || path.includes("controls")) return turn?.candidates.task.bindingFailure ?? "筛选条件与字段类型或可用的筛选方式不匹配。"
    if (path.includes("count") && path.includes("aggregates")) return "计数卡会统计查询行数，不能再对单行聚合结果计数。聚合输出应绑定到指标卡。"
    if (path.includes("aggregates")) return "统计函数与查询字段或输出列不匹配。"
    if (path.includes("fields") || path.includes("columns")) return "查询列与已核实的可用字段不一致。"
    if (path.includes("datasourceId")) return "无法在本轮授权范围内匹配查询的数据源。"
    if (path.includes("title")) return "生成的标题为空或超出了长度限制。"
    if (path[0] === "editPlan") return "生成的改动超出了本次编辑计划。"
    if (path[0] === "operations") return "生成的编辑操作无法应用到当前工作台。"
    if (path[0] === "queries") return "生成的查询不符合当前数据源的查询要求。"
    if (path[0] === "components") return "生成的组件属性不符合该组件的要求。"
}

function limitReason(turn?: Turn) {
    const limits = turn?.budget.limits
    switch (turn?.budget.stopped) {
        case "requests": return `达到了本轮模型请求上限（${limits?.modelRequests} 次）。`
        case "tools": return `达到了本轮工具调用上限（${limits?.toolCalls} 次）。`
        case "bytes": return `本轮累计发送量将超过 ${limits?.requestKiB} KiB。`
        case "context": return `本次模型上下文超过 ${limits?.promptKiB} KiB。`
        case "input": return "模型生成的工具参数超过了单次大小上限。"
        case "output": return "工具结果超过了单次或本轮累计大小上限。"
    }
}

function interruption(reason: string | undefined, turn?: Turn) {
    const outcome = turn?.context.surface === "edit" ? "原工作台已保留。" : "尚未生成预览。"
    const explain = (message: string) => message + outcome + "可以继续本页对话，无需重述需求。"
    switch (reason) {
        case "ai_tool_budget_exhausted":
        case "ai_context_too_large":
        case "ai_response_too_large":
            return explain((rejectedBinding(turn) ?? "") + (limitReason(turn) ??
                (reason === "ai_response_too_large" ? "模型返回的内容过大。" : "本轮所需的上下文超过了可处理的范围。")))
        case "ai_invalid_table_columns":
        case "ai_query_fields_unavailable":
            return explain("生成的查询列与已核实的输出字段不匹配。")
        case "ai_query_control_unsupported":
            return explain("生成的筛选方式不适用于当前字段。")
        case "ai_query_filter_invalid":
            return explain(turn?.candidates.task.bindingFailure ?? "生成的筛选条件与字段类型或可用操作不匹配。")
        case "ai_query_order_invalid":
            return explain("生成的排序字段在当前查询结果中不可用。")
        case "ai_invalid_query_plan":
            return explain(rejectedBinding(turn) ?? "查询缺少可执行的字段或条件。")
        case "ai_no_progress":
            return explain("助手连续查询后没有获得新的可用信息，已停止重复请求。")
        case "ai_invalid_tool_call":
            return explain(rejectedBinding(turn) ?? "模型选择的工具或参数与当前可用操作不匹配。")
        case "ai_invalid_reference":
            return explain("模型引用了本轮没有生成的结果。")
        case "ai_invalid_response":
            return explain("模型没有返回可执行的操作或可交付的答复。")
        case "ai_invalid_workspace":
            return explain(rejectedBinding(turn) ?? "模型返回的工作台缺少有效的组件或查询定义。")
    }
}

export function invalidDecision(error: unknown) {
    return error instanceof ServiceError && (error.reason === "ai_invalid_tool_call" ||
        error.reason === "ai_invalid_response" || error.reason === "ai_invalid_reference")
}

export async function checkDelivery(turn: Turn) {
    turn.check()
    await turn.scope.assertStructureCurrent(turn.signal)
    turn.check()
}

// A final explanation is optional. Only the caller that has already validated
// a terminal document may substitute that document for a missing explanation.
export function optionalSummaryFailed(error: unknown) {
    return error instanceof ServiceError && (interruption(error.reason) !== undefined ||
        error.reason === "ai_connection_failed" || error.reason === "ai_provider_unavailable" || error.reason === "ai_daily_budget_exhausted" ||
        error.reason === "ai_timeout" || error.reason === "ai_rate_limited" || error.reason === "ai_request_rejected")
}

export async function recoverTurn(turn: Turn, error: unknown, privateTask?: "script" | "rule"): Promise<AssistantBlock[]> {
    if (!(error instanceof ServiceError)) throw error
    const text = interruption(error.reason, turn)
    if (!text) throw error
    turn.options.onStage?.("delivery")
    await checkDelivery(turn)
    const reason = error.reason === "ai_invalid_tool_call" ? "invalid_step"
        : error.reason === "ai_invalid_reference" ? "invalid_reference"
        : error.reason === "ai_invalid_response" ? "missing_step"
        : error.reason === "ai_no_progress" ? "no_progress"
        : error.reason === "ai_tool_budget_exhausted" || error.reason === "ai_context_too_large" ||
            error.reason === "ai_response_too_large" ? "turn_limit" : "validation"
    turn.options.record?.({ kind: "decision", reason })
    const privateText = privateTask === "script" ? "脚本提案的结构或目标未通过校验，未生成可试运行的脚本。原工作台已保留。"
        : privateTask === "rule" ? "业务规则的参数或适用范围未通过校验，尚未保存。可以继续本页对话。"
        : turn.pendingDisplay ? "显示规则还没改动。希望在哪些条件下改变显示效果？" : undefined
    if (privateText) return [{ kind: "question", text: privateText, options: [], privateContext: true }]
    if ("previousFailure" in turn.context && turn.context.previousFailure) {
        return [{ kind: "text", text, refs: [], blocked: reason }]
    }
    return [{ kind: "question", text, options: [], blocked: reason }]
}
