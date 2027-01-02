import { isReadStatement } from "../datasources/sql/syntax.js"
import { modelToolSchema } from "../../shared/schemas/assistant-trace.js"
import { directoryTools, isDirectoryRead } from "./tools/directory-tools.js"
import { rejectedInput } from "./validation-feedback.js"

export const historyTools = {
    search_conversation: "parallel", read_conversation: "parallel",
    get_previous_attempts: "parallel", get_workspace_changes: "parallel",
} as const
// A read can require its own step without losing lookup, reuse or paging.
const readTools = {
    ...historyTools,
    list_api_actions: "parallel", describe_workspace: "parallel", describe_dataset: "parallel",
    list_workspace_capabilities: "parallel",
    read_task_progress: "parallel", read_workspace_rules: "parallel",
} satisfies Record<string, "parallel" | "single">
export type ReadTool = keyof typeof readTools | keyof typeof directoryTools

export function isReadTool(tool: string): tool is ReadTool {
    return Object.hasOwn(readTools, tool) || isDirectoryRead(tool)
}

// Describe effects, never a next step. Being listed here grants no authority.
// Tools are still intersected with the current source, editor and privacy scope.
type Policy = {
    checkpoint?: true
    batch?: "select" | "inspection"
}
const policies: Record<string, Policy> = {
    validate_query: { checkpoint: true, batch: "select" },
    repair_proposal: { checkpoint: true },
    inspect_proposal: { batch: "inspection" },
    update_task_progress: { checkpoint: true },
    inspect_field: { checkpoint: true },
    propose_workspace: { checkpoint: true },
}
function policy(tool: string) {
    return Object.hasOwn(policies, tool) ? policies[tool] : undefined
}
export function supportsCheckpoint(tool: string) {
    return isReadTool(tool) || policy(tool)?.checkpoint === true
}
export function batchMode(tool: string) {
    return canBatchRead(tool) ? "parallel" : policy(tool)?.batch ?? "single"
}

export function canBatchRead(tool: string) {
    if (!isReadTool(tool)) return false
    return (isDirectoryRead(tool) ? directoryTools[tool].mode : readTools[tool]) === "parallel"
}

// Validate before applying any evidence or operation.
export function checkBatch(names: readonly string[], single: boolean, inputs: readonly unknown[] = []) {
    if (names.length < 2) return
    if (!single && names.every(name => batchMode(name) === "inspection")) return
    const firstInvalid = single ? 1 : names.findIndex((name, i) => {
        const input = inputs[i]
        // Classification only. Every query must still pass the active source
        // contract, binder, compiler and database preparation independently.
        if (batchMode(name) === "select" && input && typeof input === "object" && "sql" in input &&
            typeof input.sql === "string" && isReadStatement(input.sql)) return false
        return !canBatchRead(name)
    })
    if (firstInvalid < 0) return
    const safe = (name: string) => modelToolSchema.safeParse(name).data ?? "unknown_tool"
    const tool = safe(names[firstInvalid]!)
    const cause = single ? "当前每步仅允许一次调用。" : batchMode(tool) === "inspection"
        ? "查看提案只能与同修订的查看项组合，可在一次调用中提交多个 items。"
        : "第 " + (firstInvalid + 1) + " 项 " + tool + " 必须单独调用。"
    throw rejectedInput([{
        code: "metadata_only", stage: "contract", tool, callIndex: firstInvalid, path: ["calls", firstInvalid],
        reason: cause + "本批全部未执行。" + (single ? "本步只提交一个调用。" :
            "可直接单独提交，也可重新组合相互独立的并行读取和只读预检。") + "已有资料可直接复用。",
        batch: { mode: single ? "single" : "reads", tools: names.slice(0, 12).map(safe), count: names.length, firstInvalid, executed: false },
    }])
}
