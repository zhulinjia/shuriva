import type { ToolSet } from "ai"
import type { ModelStep } from "./schemas/model-output.js"
import { datasetDefaults, resolveToolDefaults } from "./tool-defaults.js"
import { declarations } from "./tools/declarations.js"
import type { z } from "zod"
import { describeDataset } from "./tools/describe-dataset.js"
import { listDatasets } from "./tools/list-datasets.js"
import { listApiActions } from "./tools/list-api-actions.js"
import { listWorkspaceCapabilities } from "./tools/list-workspace-capabilities.js"
import { queryDataset } from "./tools/query-dataset.js"
import { proposeSql, validateQuery } from "./tools/propose-sql.js"
import { describeWorkspace, proposeWorkspace } from "./tools/workspace.js"
import type { ToolStep, WorkspaceToolContext, WorkspaceToolDefinition, WorkspaceToolEvent, WorkspaceToolResult } from "./tools/types.js"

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
    target?: ToolStep["target"]
    signal: AbortSignal
    onEvent?(event: WorkspaceToolEvent): void
    trace?(event: WorkspaceToolEvent, input: unknown, result?: WorkspaceToolResult<unknown>): void
}

export type RegisteredTool = WorkspaceToolDefinition<string, z.ZodType, unknown>

/** Only declarations leave this process. All calls run through one turn's budget. */
export class WorkspaceTools {
    readonly tools: ToolSet
    readonly #definitions = new Map<string, RegisteredTool>()
    readonly #options: WorkspaceToolOptions
    readonly #evidence = new Set<"workspace" | "dataset" | "apiAction">()
    #calls = 0
    #resultBytes = 0

    constructor(options: WorkspaceToolOptions, extensions: readonly RegisteredTool[] = []) {
        this.#options = options
        const definitions = [
            listWorkspaceCapabilities,
            ...(options.apiActions?.length ? [listApiActions] : []),
            ...(options.sources.length ? [listDatasets, describeDataset, getBusinessRules, proposeBusinessRule] : []),
            ...(options.describeWorkspace ? [describeWorkspace] : []),
            ...(options.propose && options.observedColumns ? [queryDataset] : []),
            ...(options.propose ? [proposeWorkspace] : []),
            ...(options.describeSql ? [validateQuery, proposeSql] : []),
            ...extensions,
        ]
        this.tools = declarations(definitions)
        for (const definition of definitions) this.#definitions.set(definition.name, definition)
    }

    get remainingCalls() {
        return Math.max(0, MAX_WORKSPACE_TOOL_CALLS - this.#calls)
    }

    resolve(call: Extract<ModelStep, { kind: "call" }>) {
        return withinToolInputLimit(call.args) ? resolveToolDefaults(call, this.#options) : call
    }

    forStep(required?: string, repairMode?: string) {
        const step: ToolStep = {
            target: this.#options.target ?? (this.#options.describeWorkspace ? "edit" : "new"),
            evidence: this.#evidence, repairMode, defaults: required ? {} : datasetDefaults(this.#options),
        }
        const active = [...this.#definitions.values()].filter(def => !required || def.name === required)
        return declarations(active.map(def => def.parametersForStep
            ? { ...def, inputSchema: def.parametersForStep(step) } : def))
    }

    run(name: string, input: unknown): WorkspaceToolResult<unknown> {
        this.#options.signal.throwIfAborted()
        const started = performance.now()
        const definition = this.#definitions.get(name)
        let result: WorkspaceToolResult<unknown> | undefined
        try {
            result = this.execute(definition, input)
            this.#options.signal.throwIfAborted()
            return result
        } finally {
            this.report(definition, input, started, result)
        }
    }

    private report(definition: RegisteredTool | undefined, input: unknown, started: number, result?: WorkspaceToolResult<unknown>) {
        try {
            const event: WorkspaceToolEvent = {
                tool: definition?.name ?? "unknown_tool",
                code: result?.ok ? "ok" : result?.code ?? "unavailable",
                elapsedMs: Math.round(performance.now() - started),
            }
            this.#options.trace?.(event, input, result)
            this.#options.onEvent?.(event)
        } catch {
            // Diagnostics cannot affect the task.
        }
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
        if (result.ok && definition.provides) this.#evidence.add(definition.provides)
        return result
    }
}
