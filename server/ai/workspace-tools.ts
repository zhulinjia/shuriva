import type { ToolSet } from "ai"
import type { z } from "zod"
import { describeDataset } from "./tools/describe-dataset.js"
import { validateCountEdit } from "./tools/count-edit.js"
import { listDatasets } from "./tools/list-datasets.js"
import { listWorkspaceCapabilities } from "./tools/list-workspace-capabilities.js"
import type {
    WorkspaceToolContext,
    WorkspaceToolDefinition,
    WorkspaceToolEvent,
    WorkspaceToolName,
    WorkspaceToolResult,
    WorkspaceToolRuntime,
} from "./tools/types.js"
import { validateWorkspaceDraft } from "./tools/validate-workspace-draft.js"

export const MAX_WORKSPACE_TOOL_CALLS = 8
const MAX_TOOL_INPUT_BYTES = 100_000
const MAX_TOOL_RESULT_BYTES = 64_000
const MAX_TOTAL_TOOL_RESULT_BYTES = 192_000

function jsonSize(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value) ?? "")
}

type WorkspaceToolOptions = WorkspaceToolContext & {
    countEdit?: boolean
    signal: AbortSignal
    onEvent?(event: WorkspaceToolEvent): void
}

/** One budget is shared by every tool call in a single workspace generation. */
export class WorkspaceTools implements WorkspaceToolRuntime {
    readonly tools: ToolSet
    readonly #options: WorkspaceToolOptions
    #calls = 0
    #resultBytes = 0
    #exceeded = false

    constructor(options: WorkspaceToolOptions) {
        this.#options = options
        this.tools = options.countEdit
            ? { [validateCountEdit.name]: this.bind(validateCountEdit) }
            : {
                  [listDatasets.name]: this.bind(listDatasets),
                  [describeDataset.name]: this.bind(describeDataset),
                  [listWorkspaceCapabilities.name]: this.bind(listWorkspaceCapabilities),
                  [validateWorkspaceDraft.name]: this.bind(validateWorkspaceDraft),
              }
    }

    exhausted() {
        return this.#calls >= MAX_WORKSPACE_TOOL_CALLS
    }

    wasExceeded() {
        return this.#exceeded
    }

    reportMalformed(name: string) {
        this.report(this.toolName(name), "invalid_input")
    }

    reportBudgetExceeded(name?: string) {
        this.markExceeded(this.toolName(name))
    }

    private toolName(name?: string): WorkspaceToolEvent["tool"] {
        return name && Object.hasOwn(this.tools, name) ? (name as WorkspaceToolName) : "unknown_tool"
    }

    private report(tool: WorkspaceToolEvent["tool"], code: WorkspaceToolEvent["code"], started = performance.now()) {
        try {
            this.#options.onEvent?.({ tool, code, elapsedMs: Math.round(performance.now() - started) })
        } catch {
            // Observability must not change model behavior or expose callback errors.
        }
    }

    private markExceeded(tool: WorkspaceToolEvent["tool"], started?: number) {
        if (this.#exceeded) return
        this.#exceeded = true
        this.report(tool, "budget_exhausted", started)
    }

    private bind<Name extends WorkspaceToolName, Schema extends z.ZodType, Output>(definition: WorkspaceToolDefinition<Name, Schema, Output>) {
        return {
            description: definition.description,
            inputSchema: definition.inputSchema,
            strict: false,
            execute: (input: unknown) => this.execute(definition, input),
        }
    }

    private execute<Name extends WorkspaceToolName, Schema extends z.ZodType, Output>(
        definition: WorkspaceToolDefinition<Name, Schema, Output>,
        input: unknown,
    ): WorkspaceToolResult<Output> {
        this.#options.signal.throwIfAborted()
        const started = performance.now()
        this.#calls++
        if (this.#calls > MAX_WORKSPACE_TOOL_CALLS) {
            this.markExceeded(definition.name, started)
            return { ok: false, code: "budget_exhausted", message: "本次生成已达到工具调用上限。" }
        }
        let result: WorkspaceToolResult<Output>
        try {
            const parsed = jsonSize(input) <= MAX_TOOL_INPUT_BYTES ? definition.inputSchema.safeParse(input) : undefined
            result = parsed?.success
                ? definition.execute(parsed.data, this.#options)
                : { ok: false, code: "invalid_input", message: "工具参数无效或体积过大。" }
            const size = jsonSize(result)
            if (size > MAX_TOOL_RESULT_BYTES || this.#resultBytes + size > MAX_TOTAL_TOOL_RESULT_BYTES) {
                result = { ok: false, code: "output_limit", message: "可返回的信息超出上限，请缩小范围。" }
            } else {
                this.#resultBytes += size
            }
        } catch {
            result = { ok: false, code: "unavailable", message: "无法完成本次工具调用。" }
        }
        this.#options.signal.throwIfAborted()
        this.report(definition.name, result.ok ? "ok" : result.code, started)
        return result
    }
}
