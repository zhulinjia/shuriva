import {
    agentLogCursorSchema, agentLogDetailSchema, agentLogFilterSchema, agentLogPageSchema, type AgentLogFilter,
} from "@shared/schemas/agent-log"
import { uuidSchema } from "@shared/schemas/identifiers"
import { api } from "./http"

const executions = "/assistant/executions"

export function listExecutions(filter: AgentLogFilter, signal: AbortSignal) {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(agentLogFilterSchema.parse(filter))) {
        if (value !== undefined) params.set(key, String(value))
    }
    return api(executions + (params.size ? "?" + params : ""), {
        signal, response: { schema: agentLogPageSchema, message: "无法读取 AI 执行日志。" },
    })
}

export async function readExecution(traceId: string, after: number | undefined, signal: AbortSignal) {
    const { after: cursor } = agentLogCursorSchema.parse({ after })
    const path = executions + "/" + uuidSchema.parse(traceId) + (cursor === undefined ? "" : "?after=" + cursor)
    const detail = await api(path, {
        signal, response: { schema: agentLogDetailSchema, message: "无法读取 AI 执行明细。" },
    })
    // Never combine a different trace or a repeated page with an open execution.
    let last = cursor ?? 0
    if (detail.summary.traceId !== traceId) throw new Error("日志编号不匹配。")
    for (const { seq } of detail.entries) {
        if (seq <= last) throw new Error("日志事件顺序异常。")
        last = seq
    }
    if (detail.next !== null && (!detail.entries.length || detail.next !== last)) throw new Error("日志后续位置无效。")
    return detail
}
