import { isReadTool, requiresPresentation } from "./turn-reads.js"
import { parseToolInput } from "./validation-feedback.js"
import type { ToolSet } from "ai"
import type { ModelStep } from "./schemas/model-output.js"
import { resolveToolDefaults } from "./tool-defaults.js"
import { declarations } from "./tools/declarations.js"
import type { z } from "zod"
import { toolCatalog, type ToolScope } from "./tools/catalog.js"
import type { ToolEvidence, ToolStep, WorkspaceToolDefinition, WorkspaceToolEvent, WorkspaceToolResult } from "./tools/types.js"
import { type proposalSchema, replanSchema } from "./schemas/workspace-tool-input.js"
import { workspaceModesOf } from "./schemas/workspace-modes.js"
import { replayContract } from "./schemas/proposal-parameters.js"
import { TurnBudget } from "./model-budget.js"
import { toolResultDetail } from "./activity.js"

function jsonSize(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value) ?? "")
}

type WorkspaceToolOptions = ToolScope & {
    consultation?: boolean
    history?: RegisteredTool[]
    budget?: TurnBudget
    signal: AbortSignal
    onEvent?(event: WorkspaceToolEvent): void
    trace?(event: WorkspaceToolEvent, input: unknown, result?: WorkspaceToolResult<unknown>, system?: boolean): void
}

export type RegisteredTool = WorkspaceToolDefinition<string, z.ZodType, unknown>

export const replanTools = declarations([{
    name: "replan", inputSchema: replanSchema, rawInput: true,
    description: "放弃未执行的方案，重新选择授权范围内的对象和步骤。保留本轮已核实的元数据，不改变权限。",
}])

/** Only declarations leave this process. All calls run through one turn's budget. */
export class WorkspaceTools {
    readonly #definitions = new Map<string, RegisteredTool>()
    readonly #options: WorkspaceToolOptions
    readonly #step: ReturnType<typeof toolCatalog>["step"]
    #active?: { editPlan?: ToolStep["editPlan"]; append: boolean; evidenceSize: number; tools: ToolSet
        schemas: Map<string, z.ZodType>; workspaceModes: readonly string[] }
    readonly #evidence = new Set<ToolEvidence>()
    readonly budget: TurnBudget
    #calls = 0
    #resultBytes = 0
    #requiredBytes = 0

    constructor(options: WorkspaceToolOptions, extensions: readonly RegisteredTool[] = []) {
        if (extensions.some(tool => Object.hasOwn(replanTools, tool.name))) throw new Error("Reserved planning tool")
        this.#options = options
        this.budget = options.budget ?? new TurnBudget()
        const catalog = toolCatalog(options)
        this.#step = catalog.step
        const executable = options.consultation ? [] : [...catalog.definitions, ...(options.standaloneOnly ? [] : extensions)]
        for (const definition of [...executable, ...options.history ?? []]) {
            if (this.#definitions.has(definition.name)) throw new Error("Duplicate tool registration")
            this.#definitions.set(definition.name, definition)
        }
        this.activeTools()
    }

    get remainingCalls() {
        return Math.max(0, (this.budget.limits.toolCalls ?? Infinity) - this.#calls)
    }

    // Reserve space for the instruction and progress. Both the final tool
    // result and the next serialized request remain subject to hard limits.
    reserveContext(bytes: number) { this.#requiredBytes = bytes }

    get readRoom() {
        return Math.max(0, Math.min(this.budget.remainingInputBytes, this.budget.planBytes) - this.#requiredBytes)
    }

    get remainingOutput() { return this.budget.limits.totalToolOutputBytes - this.#resultBytes }

    get pageBytes() {
        return Math.min(this.budget.limits.toolOutputBytes, this.remainingOutput, this.readRoom,
            Math.min(this.budget.remainingInputBytes, this.budget.planBytes) * 3 / 4)
    }

    withinInput(value: unknown) {
        return this.budget.withinInput(value)
    }

    resolve(call: Extract<ModelStep, { kind: "call" }>) {
        if (!this.withinInput(call.args)) this.budget.stop("input")
        return resolveToolDefaults(call, this.#options)
    }

    // Keep only this turn's current declaration. Rebuild when observed
    // capabilities or the selected plan change, including after a replan.
    private activeTools(editPlan?: ToolStep["editPlan"]) {
        const step = this.#step(this.#evidence, editPlan)
        const current = this.#active
        if (current && current.editPlan === editPlan && current.append === step.append &&
            current.evidenceSize === this.#evidence.size) return current
        const resolved = [...this.#definitions.values()].map(def => ({
            ...def, ...def.forStep?.(step),
            rawInput: isReadTool(def.name) ? true as const : def.rawInput,
        }))
        const tools = declarations(resolved)
        const schemas = new Map(resolved.map(({ name, inputSchema }) => [name, inputSchema]))
        const proposal = resolved.find(def => def.name === "propose_workspace")
        const workspaceModes = workspaceModesOf(proposal?.inputSchema)
        this.#active = { editPlan, append: step.append, evidenceSize: this.#evidence.size, tools, schemas, workspaceModes }
        return this.#active
    }

    get tools(): ToolSet {
        return this.activeTools(this.#active?.editPlan).tools
    }

    get workspaceModes() {
        return this.activeTools(this.#active?.editPlan).workspaceModes
    }

    forStep(editPlan?: ToolStep["editPlan"]) {
        if (this.#options.consultation) return {}
        const tools = { ...this.activeTools(editPlan).tools, ...replanTools }
        // A value mapping is available only to the dedicated, reference-bound step.
        delete tools.apply_field_dictionary
        return tools
    }

    // Use the same authorized projection without registering fields, actions,
    // references or other evidence for a batch that might be rejected.
    previewRead(name: string, input: unknown, remaining = this.remainingOutput) {
        if (!requiresPresentation(name)) return
        const definition = this.#definitions.get(name)
        if (!definition) return
        const parsed = parseToolInput(definition.inputSchema, input)
        if (!parsed.success) return
        const { inspectionTarget } = this.#options
        return definition.execute(parsed.data, {
            ...this.#options, remainingBytes: Math.min(remaining, this.pageBytes),
            recordPage: undefined, recordApiAction: undefined, recordAction: undefined,
            inspectionTarget: (id, table, field) => inspectionTarget?.(id, table, field, true),
        })
    }

    accountPrivateResult(result: WorkspaceToolResult<unknown>) {
        if (!this.account(result).ok) this.budget.stop("output")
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

    async runPrepared(name: string, input: unknown, prepare: (result: WorkspaceToolResult<unknown>) => Promise<WorkspaceToolResult<unknown>>,
        system = false, staged = false) {
        this.#options.signal.throwIfAborted()
        const started = performance.now()
        const definition = this.#definitions.get(name)
        let result: WorkspaceToolResult<unknown> | undefined
        try {
            const checked = this.execute(definition, input, staged)
            result = checked.ok ? await prepare(checked) : checked
            if (name === "inspect_field" && checked.ok) {
                this.#resultBytes -= jsonSize(checked)
                result = this.account(result)
            }
            this.#options.signal.throwIfAborted()
            return result
        } finally {
            this.report(definition, input, started, result, system)
        }
    }

    private report(definition: RegisteredTool | undefined, input: unknown, started: number, result?: WorkspaceToolResult<unknown>, system = false) {
        try {
            const tool = definition?.name ?? "unknown_tool"
            const event: WorkspaceToolEvent = {
                tool, ...toolResultDetail(tool, result),
                code: result?.ok ? "ok" : result?.code ?? "unavailable",
                elapsedMs: Math.round(performance.now() - started),
            }
            this.#options.trace?.(event, input, result, system)
            this.#options.onEvent?.(event)
        } catch {
            // Diagnostics cannot affect the task.
        }
    }

    private execute(definition: RegisteredTool | undefined, input: unknown, staged = false): WorkspaceToolResult<unknown> {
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
        const active = this.activeTools(this.#active?.editPlan)
        const replay = staged && definition.name === "propose_workspace" && active.workspaceModes.includes("operations")
        const schema = replay ? replayContract(this.#step(this.#evidence, active.editPlan)) : active.schemas.get(definition.name)!
        const parsed = parseToolInput(schema, input)
        if (!parsed.success) return { ok: false, code: "invalid_input", message: "请核对本次工具参数。", validation: parsed.validation }
        const propose = this.#options.propose
        const context = { ...this.#options, remainingBytes: this.pageBytes,
            ...(replay && propose && { propose: (input: z.output<typeof proposalSchema>) => propose(input, true) }) }
        const result = this.account(definition.execute(parsed.data, context))
        const provided = result.ok && definition.provides?.(result.data)
        if (provided) this.#evidence.add(provided)
        return result
    }

    private account(result: WorkspaceToolResult<unknown>): WorkspaceToolResult<unknown> {
        const size = jsonSize(result)
        if (size > this.budget.limits.toolOutputBytes || this.#resultBytes + size > this.budget.limits.totalToolOutputBytes) {
            this.budget.stopped = "output"
            return { ok: false, code: "output_limit", message: "可返回的信息超出上限，请缩小范围。" }
        }
        this.#resultBytes += size
        return result
    }
}
