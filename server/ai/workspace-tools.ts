import type { ToolSet } from "ai"
import type { z } from "zod"
import { describeDataset } from "./tools/describe-dataset.js"
import { listDatasets } from "./tools/list-datasets.js"
import { listWorkspaceCapabilities } from "./tools/list-workspace-capabilities.js"
import { queryDataset } from "./tools/query-dataset.js"
import { proposeSql, validateQuery } from "./tools/propose-sql.js"
import { describeWorkspace, proposeWorkspace } from "./tools/workspace.js"
import type { WorkspaceToolContext, WorkspaceToolDefinition, WorkspaceToolEvent, WorkspaceToolResult } from "./tools/types.js"

import { getBusinessRules, proposeBusinessRule } from "./tools/business-rules.js"

export const MAX_WORKSPACE_TOOL_CALLS = 8

const MAX_TOOL_INPUT_BYTES = 100_000
const MAX_TOOL_RESULT_BYTES = 64_000
const MAX_TOTAL_TOOL_RESULT_BYTES = 192_000

function jsonSize(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value) ?? "")
}

export function withinToolInputLimit(value: unknown) {
    return jsonSize(value) <= MAX_TOOL_INPUT_BYTES
}

type WorkspaceToolOptions = WorkspaceToolContext & {
    signal: AbortSignal
    onEvent?(event: WorkspaceToolEvent): void
}

export type RegisteredTool = WorkspaceToolDefinition<string, z.ZodType, unknown>

/** Only declarations leave this process. All calls run through one turn's budget. */
export class WorkspaceTools {
    readonly tools: ToolSet = {}
    readonly #definitions = new Map<string, RegisteredTool>()
    readonly #options: WorkspaceToolOptions
    #calls = 0
    #resultBytes = 0

    constructor(options: WorkspaceToolOptions, extensions: readonly RegisteredTool[] = []) {
        this.#options = options
        const definitions = [
            listWorkspaceCapabilities,
            ...(options.sources.length ? [listDatasets, describeDataset, getBusinessRules, proposeBusinessRule] : []),
            ...(options.describeWorkspace ? [describeWorkspace] : []),
            ...(options.propose && options.observedColumns ? [queryDataset] : []),
            ...(options.propose ? [proposeWorkspace] : []),
            ...(options.describeSql ? [validateQuery, proposeSql] : []),
            ...extensions,
        ]
        for (const definition of definitions) {
            const { name, description, inputSchema } = definition
            if (name === "finish_turn" || name in this.tools) throw new Error("Invalid or duplicate tool registration")
            this.#definitions.set(name, definition)
            this.tools[name] = { description, inputSchema, strict: false }
        }
    }

    get remainingCalls() {
        return Math.max(0, MAX_WORKSPACE_TOOL_CALLS - this.#calls)
    }

    run(name: string, input: unknown): WorkspaceToolResult<unknown> {
        this.#options.signal.throwIfAborted()
        const started = performance.now()
        const definition = this.#definitions.get(name)
        const result = this.execute(definition, input)
        this.#options.signal.throwIfAborted()
        try {
            this.#options.onEvent?.({
                tool: definition?.name ?? "unknown_tool",
                code: result.ok ? "ok" : result.code,
                elapsedMs: Math.round(performance.now() - started),
            })
        } catch {
            // Diagnostics cannot affect the task.
        }
        return result
    }

    private execute(definition: RegisteredTool | undefined, input: unknown): WorkspaceToolResult<unknown> {
        if (++this.#calls > MAX_WORKSPACE_TOOL_CALLS) return { ok: false, code: "budget_exhausted", message: "本次工具调用已达上限。" }
        if (!definition) return { ok: false, code: "scope_restricted", message: "工具不可用。" }
        const parsed = withinToolInputLimit(input) && definition.inputSchema.safeParse(input)
        if (!parsed || !parsed.success) return { ok: false, code: "invalid_input", message: "工具参数无效或体积过大。" }
        const result = definition.execute(parsed.data, this.#options)
        const size = jsonSize(result)
        if (size > MAX_TOOL_RESULT_BYTES || this.#resultBytes + size > MAX_TOTAL_TOOL_RESULT_BYTES) {
            return { ok: false, code: "output_limit", message: "可返回的信息超出上限，请缩小范围。" }
        }
        this.#resultBytes += size
        return result
    }
}
