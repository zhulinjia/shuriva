import { isReadTool } from "./turn-reads.js"
import { schemaFeedback } from "./validation-feedback.js"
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
import { dataAddition } from "./workspace-task.js"
import { TurnBudget } from "./model-budget.js"

function jsonSize(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value) ?? "")
}

type WorkspaceToolOptions = WorkspaceToolContext & {
    budget?: TurnBudget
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
    readonly budget: TurnBudget
    #calls = 0
    #expanded = false
    #resultBytes = 0

    constructor(options: WorkspaceToolOptions, extensions: readonly RegisteredTool[] = []) {
        this.#options = options
        this.budget = options.budget ?? new TurnBudget()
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
        return Math.max(0, (this.budget.limits.toolCalls ?? Infinity) - this.#calls)
    }

    withinInput(value: unknown) {
        return this.budget.withinInput(value)
    }

    // A server-side binding change is a validation of the same proposal.
    // Never dispatch an additional tool or bypass the proposal contract.
    validateCorrection(input: unknown): WorkspaceToolResult<unknown> {
        this.#options.signal.throwIfAborted()
        if (!this.withinInput(input)) this.budget.stop("input")
        const parsed = proposeWorkspace.inputSchema.safeParse(input)
        if (!parsed.success || !this.#definitions.has(proposeWorkspace.name)) {
            return { ok: false, code: "invalid_input", message: "工作台提案格式不正确。" }
        }
        return proposeWorkspace.execute(parsed.data, this.#options)
    }

    resolve(call: Extract<ModelStep, { kind: "call" }>) {
        if (!this.withinInput(call.args)) this.budget.stop("input")
        return resolveToolDefaults(call, this.#evidence.has("workspace") ? this.#options : { ...this.#options, visibleQueries: undefined })
    }

    forStep(required?: string, repairMode?: string, editPlan?: ToolStep["editPlan"]) {
        const step: ToolStep = {
            target: this.#options.target ?? (this.#options.describeWorkspace ? "edit" : "new"),
            evidence: this.#evidence, repairMode, editPlan, defaults: required ? {} : datasetDefaults(this.#options),
        }
        // A data addition compiles to a bounded operation batch, never a standalone preview.
        const plannedEdit = editPlan && editPlan.actions[0]?.kind !== "other"
        const addition = dataAddition(editPlan)
        const active = [...this.#definitions.values()].filter(def => {
            if (required) return def.name === required
            // Never advertise a free-form candidate in place of the actual
            // document schema. Complex reads unlock it via the capabilities tool.
            if (def.name === proposeWorkspace.name && this.#options.task &&
                !this.#expanded && !this.#options.apiActions?.length && this.#definitions.has(queryDataset.name) &&
                (step.target === "new" || editPlan?.actions[0]?.kind === "other" || !!addition)) return false
            if (!plannedEdit) return true
            if (!addition) return def.name !== queryDataset.name
            if ([validateQuery.name, proposeSql.name, proposeBusinessRule.name].some(name => name === def.name)) return false
            return true
        })
        // Defer metadata argument validation to the same preflight for native and catalog providers.
        return declarations(active.map(def => ({
            ...def, inputSchema: def.parametersForStep?.(step) ?? def.inputSchema,
            rawInput: isReadTool(def.name) ? true : def.rawInput,
        })))
    }

    afterReuse(tool: string, plan?: ToolStep["editPlan"]) {
        const available = this.forStep(undefined, undefined, plan)
        const hasData = this.#evidence.has("dataset")
        if (hasData && dataAddition(plan)) {
            // A candidate or one business question can resolve a stalled addition.
            return Object.fromEntries(Object.entries(available).filter(([key]) =>
                key === queryDataset.name || key === proposeWorkspace.name || key === listWorkspaceCapabilities.name))
        }
        delete available[tool]
        if (hasData) delete available.list_datasets
        return available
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
        if (!this.remainingCalls) {
            this.budget.stopped = "tools"
            return { ok: false, code: "budget_exhausted", message: "本次工具调用已达上限。" }
        }
        this.#calls++
        if (!definition) return { ok: false, code: "scope_restricted", message: "工具不可用。" }
        if (!this.withinInput(input)) {
            this.budget.stopped = "input"
            return { ok: false, code: "output_limit", message: "工具参数过大。" }
        }
        const parsed = definition.inputSchema.safeParse(input)
        if (!parsed.success) return { ok: false, code: "invalid_input", message: "工具参数无效或体积过大。", validation: schemaFeedback(parsed.error) }
        if ((definition.name === queryDataset.name || definition.name === proposeWorkspace.name || definition.name === proposeSql.name) &&
            parsed.data && typeof parsed.data === "object" && "continuation" in parsed.data) {
            const choice = parsed.data.continuation
            if (choice === "new" || choice === "resume" || choice === "supplement") this.#options.task?.continueAs(choice)
        }
        const result = definition.execute(parsed.data, this.#options)
        if (result.ok && definition.name === listWorkspaceCapabilities.name) this.#expanded = true
        const size = jsonSize(result)
        if (size > this.budget.limits.toolOutputBytes || this.#resultBytes + size > this.budget.limits.totalToolOutputBytes) {
            this.budget.stopped = "output"
            return { ok: false, code: "output_limit", message: "可返回的信息超出上限，请缩小范围。" }
        }
        this.#resultBytes += size
        if (result.ok && definition.provides) this.#evidence.add(definition.provides)
        return result
    }
}
