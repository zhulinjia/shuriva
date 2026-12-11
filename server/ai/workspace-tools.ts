import type { ToolSet } from "ai"
import type { z } from "zod"
import { describeDataset } from "./tools/describe-dataset.js"
import { validateCountEdit } from "./tools/count-edit.js"
import { listDatasets } from "./tools/list-datasets.js"
import { listWorkspaceCapabilities } from "./tools/list-workspace-capabilities.js"
import type {
    WorkspaceDraftIssue,
    WorkspaceToolDataset,
    WorkspaceToolDefinition,
    WorkspaceToolEvent,
    WorkspaceToolName,
    WorkspaceToolResult,
    WorkspaceToolRuntime,
    WorkspaceToolSource,
} from "./tools/types.js"
import { validateWorkspaceDraft } from "./tools/validate-workspace-draft.js"

export const MAX_WORKSPACE_TOOL_CALLS = 8
const MAX_TOOL_INPUT_BYTES = 100_000
const MAX_TOOL_RESULT_BYTES = 64_000
const MAX_TOTAL_TOOL_RESULT_BYTES = 192_000

function jsonSize(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value) ?? "")
}

export function createWorkspaceTools(options: {
    sources: readonly WorkspaceToolSource[]
    getDataset(sourceId: string, tableName: string): WorkspaceToolDataset | undefined
    validate(document: unknown): readonly WorkspaceDraftIssue[]
    countEdit?: boolean
    signal: AbortSignal
    onEvent?(event: WorkspaceToolEvent): void
}): WorkspaceToolRuntime {
    let calls = 0
    let resultBytes = 0
    let exceeded = false

    function report(tool: WorkspaceToolEvent["tool"], code: WorkspaceToolEvent["code"], started = performance.now()) {
        try {
            options.onEvent?.({ tool, code, elapsedMs: Math.round(performance.now() - started) })
        } catch {
            // Observability must not change model behavior or expose callback errors.
        }
    }

    function markExceeded(tool: WorkspaceToolEvent["tool"], started?: number) {
        if (exceeded) return
        exceeded = true
        report(tool, "budget_exhausted", started)
    }

    function bind<Name extends WorkspaceToolName, Schema extends z.ZodType, Output>(definition: WorkspaceToolDefinition<Name, Schema, Output>) {
        return {
            description: definition.description,
            inputSchema: definition.inputSchema,
            strict: false,
            execute(input: unknown): WorkspaceToolResult<Output> {
                options.signal.throwIfAborted()
                const started = performance.now()
                calls++
                if (calls > MAX_WORKSPACE_TOOL_CALLS) {
                    markExceeded(definition.name, started)
                    return { ok: false, code: "budget_exhausted", message: "本次生成已达到工具调用上限。" }
                }
                let result: WorkspaceToolResult<Output>
                try {
                    const parsed = jsonSize(input) <= MAX_TOOL_INPUT_BYTES ? definition.inputSchema.safeParse(input) : undefined
                    result = parsed?.success
                        ? definition.execute(parsed.data)
                        : { ok: false, code: "invalid_input", message: "工具参数无效或体积过大。" }
                    const size = jsonSize(result)
                    if (size > MAX_TOOL_RESULT_BYTES || resultBytes + size > MAX_TOTAL_TOOL_RESULT_BYTES) {
                        result = { ok: false, code: "output_limit", message: "可返回的信息超出上限，请缩小范围。" }
                    } else {
                        resultBytes += size
                    }
                } catch {
                    result = { ok: false, code: "unavailable", message: "无法完成本次工具调用。" }
                }
                options.signal.throwIfAborted()
                report(definition.name, result.ok ? "ok" : result.code, started)
                return result
            },
        }
    }

    const list = listDatasets(options.sources)
    const describe = describeDataset(options.getDataset)
    const validate = validateWorkspaceDraft(options.validate)
    const tools: ToolSet = options.countEdit ? {
        validate_count_edit: bind(validateCountEdit(options.validate)),
    } : {
        [list.name]: bind(list),
        [describe.name]: bind(describe),
        [listWorkspaceCapabilities.name]: bind(listWorkspaceCapabilities),
        [validate.name]: bind(validate),
    } satisfies ToolSet

    function toolName(name: string | undefined): WorkspaceToolEvent["tool"] {
        return name && Object.hasOwn(tools, name) ? (name as WorkspaceToolName) : "unknown_tool"
    }

    return {
        tools,
        exhausted: () => calls >= MAX_WORKSPACE_TOOL_CALLS,
        wasExceeded: () => exceeded,
        reportMalformed(name) {
            report(toolName(name), "invalid_input")
        },
        reportBudgetExceeded(name) {
            markExceeded(toolName(name))
        },
    }
}
