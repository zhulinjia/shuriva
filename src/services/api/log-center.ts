import { logPageSchema, runtimeRecordedSchema, runtimeReportSchema, type LogFilter, type RuntimeCode } from "@shared/schemas/log-center"
import { api } from "./http"

export function listLogs(workspaceId: string, filter: LogFilter, signal: AbortSignal) {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(filter)) if (value !== undefined) params.set(key, String(value))
    const path = "/workspaces/" + encodeURIComponent(workspaceId) + "/logs"
    return api(path + "?" + params, {
        signal, response: { schema: logPageSchema, message: "无法读取运行日志。" },
    })
}

export function reportRuntime({ id, revision }: { id: string; revision: number }, code: RuntimeCode, componentId: string, parentRequestId?: string) {
    const body = runtimeReportSchema.safeParse({ revision, code, componentId, parentRequestId })
    if (!body.success) return
    // No retry queue: reports must never outlive their session or include exception details.
    void api("/workspaces/" + encodeURIComponent(id) + "/logs/runtime", {
        method: "POST", body: body.data, signal: AbortSignal.timeout(5000),
        response: { schema: runtimeRecordedSchema, message: "无法记录运行事件。" },
    }).catch(() => {})
}
