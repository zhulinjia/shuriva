import { isReadTool, requiresPresentation } from "./turn-reads.js"
import { parseToolInput } from "./validation-feedback.js"
import type { ToolSet } from "ai"
import type { ModelStep } from "./schemas/model-output.js"
import { resolveToolDefaults } from "./tool-defaults.js"
import { declarations } from "./tools/declarations.js"
import type { z } from "zod"
import { toolCatalog, type ToolScope } from "./tools/catalog.js"
import type { ToolEvidence, WorkspaceToolDefinition, WorkspaceToolEvent, WorkspaceToolResult } from "./tools/types.js"
import { type proposalSchema } from "./schemas/workspace-tool-input.js"
import { workspaceModesOf } from "./schemas/workspace-modes.js"
import { replayContract } from "./schemas/proposal-parameters.js"
import { materializeRequest, workspaceRequest } from "./schemas/workspace-request.js"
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

/** Only declarations leave this process. All calls run through one turn's budget. */
export class WorkspaceTools {
    readonly #definitions = new Map<string, RegisteredTool>()
    readonly #options: WorkspaceToolOptions
    readonly #step: ReturnType<typeof toolCatalog>["step"]
    #active?: { evidenceSize: number; tools: ToolSet
        schemas: Map<string, z.ZodType>; workspaceModes: readonly string[] }
    readonly #evidence = new Set<ToolEvidence>()
    /** Diagnostic view from the dispatched decision only. Never used for execution. */
    presentedProposal?: ToolSet[string]
    readonly budget: TurnBudget
    #calls = 0
    #resultBytes = 0
    #requiredBytes = 0

    constructor(options: WorkspaceToolOptions, extensions: readonly RegisteredTool[] = []) {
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
    // capabilities change.
    private activeTools() {
        const step = this.#step(this.#evidence)
        const current = this.#active
        if (current && current.evidenceSize === this.#evidence.size) return current
        const resolved = [...this.#definitions.values()].map(def => ({
            ...def, ...def.forStep?.(step),
            rawInput: isReadTool(def.name) ? true as const : def.rawInput,
        }))
        const tools = declarations(resolved)
        const schemas = new Map(resolved.map(({ name, inputSchema }) => [name, inputSchema]))
        const proposal = resolved.find(def => def.name === "propose_workspace")
        const workspaceModes = workspaceModesOf(proposal?.inputSchema)
        this.#active = { evidenceSize: this.#evidence.size, tools, schemas, workspaceModes }
        return this.#active
    }

    get tools(): ToolSet {
        return this.activeTools().tools
    }

    get workspaceModes() {
        return this.activeTools().workspaceModes
    }

    // Check against the executable schema, including the current edit scope.
    // The compact declaration sent to the provider is only a guide.
    checkWorkspaceInput(input: unknown) {
        const schema = this.activeTools().schemas.get("propose_workspace")
        if (!schema) return
        return parseToolInput(schema as typeof proposalSchema, input)
    }

    forStep(checkpoint = false) {
        if (this.#options.consultation) return {}
        const tools = { ...this.activeTools().tools }
        if (checkpoint && tools.propose_workspace) {
            const tool = this.#definitions.get("propose_workspace")
            if (tool?.forStep) Object.assign(tools, declarations([{ ...tool,
                ...tool.forStep({ ...this.#step(this.#evidence), checkpoint: true }) }]))
        }
        // A value mapping is available only to the dedicated, reference-bound step.
        delete tools.apply_field_dictionary
        return tools
    }

    // Use the same authorized projection without registering fields, actions,
    // references or other evidence for a batch that might be rejected.
    previewRead(name: string, input: unknown, remaining = this.remainingOutput) {
        if (!requiresPresentation(name) && name !== "validate_query") return
        const definition = this.#definitions.get(name)
        if (!definition) return
        const schema = this.activeTools().schemas.get(name)
        if (!schema) return
        const parsed = parseToolInput(schema, input)
        if (!parsed.success) return { ok: false as const, code: "invalid_input" as const, message: "请核对本次工具参数。", validation: parsed.validation }
        const { inspectionTarget } = this.#options
        return definition.execute(parsed.data, {
            ...this.#options, remainingBytes: Math.min(remaining, this.pageBytes),
            recordPage: undefined, recordApiAction: undefined, recordAction: undefined,
            inspectionTarget: (id, table, field) => inspectionTarget?.(id, table, field, true),
        })
    }

    recordBoundEdit(input: unknown, started: number, result: WorkspaceToolResult<unknown>) {
        this.#options.signal.throwIfAborted()
        if (!this.remainingCalls) this.budget.stop("tools")
        this.#calls++
        this.report(this.#definitions.get("propose_workspace"), input, started, result)
        this.accountPrivateResult(result)
    }

    accountPrivateResult(result: WorkspaceToolResult<unknown>) {
        const charged = this.account(result)
        if (!charged.ok && charged.code === "output_limit") this.budget.stop("output")
    }

    // A proposal inspection consumes the same tool/output budget without
    // producing a reusable observation or registration of binding evidence.
    accountInspection(page: object, count = 1) {
        this.#options.signal.throwIfAborted()
        if (this.remainingCalls < count) this.budget.stop("tools")
        this.#calls += count
        if (!this.account({ ok: true, data: page }).ok) this.budget.stop("output")
    }

    run(name: string, input: unknown): WorkspaceToolResult<unknown> {
        this.#options.signal.throwIfAborted()
        const started = performance.now()
        const definition = this.#definitions.get(name)
        let result: WorkspaceToolResult<unknown> | undefined
        try {
            if (name === "propose_workspace" && definition && this.withinInput(input)) {
                const parsed = workspaceRequest.safeParse(input)
                const checked = parsed.success && materializeRequest(parsed.data, this.#options.countTargetId)
                if (!checked || !checked.args || "stage" in checked.args || "allOrNothing" in checked.args)
                    return result = { ok: false, code: "invalid_input", message: "请直接提交 create、operations 或 replace。" }
                input = this.resolve({ kind: "call", tool: name, args: checked.args }).args
            }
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
        const active = this.activeTools()
        const replay = staged && definition.name === "propose_workspace" && active.workspaceModes.includes("operations")
        const schema = replay ? replayContract(this.#step(this.#evidence)) : active.schemas.get(definition.name)!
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
