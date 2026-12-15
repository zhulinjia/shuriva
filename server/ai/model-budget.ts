import { aiFailure } from "./failure.js"
import { MAX_WORKSPACE_TOOL_CALLS } from "./workspace-tools.js"

export const MAX_SENDS = MAX_WORKSPACE_TOOL_CALLS + 1

export function reserveModelSend(usage: { requests: number; bytes: number }, bytes: number) {
    if (usage.requests >= MAX_SENDS || usage.bytes + bytes > 1024 * 1024) throw aiFailure("ai_tool_budget_exhausted")
    usage.requests++
    usage.bytes += bytes
}
