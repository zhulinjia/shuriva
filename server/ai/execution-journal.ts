import type { AgentLogStep } from "../../shared/schemas/agent-log.js"
import { modelToolSchema } from "../../shared/schemas/assistant-trace.js"
import type { AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { differences, ExecutionProjection, type Json, type Snapshot } from "./execution-projection.js"
import { modelFailureDetail } from "./failure.js"
import type { WorkspaceToolResult } from "./tools/types.js"
import type { Call, Turn } from "./turn-state.js"
import type { WorkspaceModelOptions } from "./workspace-model.js"

const isolatedTools = new Set(["inspect_field", "apply_field_dictionary", "plan_transform", "write_transform", "name_fields", "select_sample_shapes"])
type Privacy = Pick<Turn, "privateContext" | "privateTask" | "inspections">
function privateStep(turn: Privacy, tool?: string) {
    return !!(turn.privateContext || turn.privateTask || turn.inspections?.active || tool && isolatedTools.has(tool))
}

function object(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value)
}

// Only the protected log receives these details. Never inject journal data into
// generation, dialogue history, ordinary diagnostic events or execution receipts.
export class ExecutionJournal {
    private modelCall = 0
    private nextCall = 0
    private readonly isolated = new Set<number>()
    private readonly reportedFailures = new WeakSet<object>()

    private readonly projection: ExecutionProjection
    private readonly previous = new Map<string, { call: number; view: Json }>()
    private initial?: Json

    get call() { return this.modelCall }

    // Isolated field naming can issue nested model calls within an edit.
    resumeCall(origin: number) { this.modelCall = origin }

    constructor(input: AssistantTurn, private readonly write: (step?: AgentLogStep) => void) {
        this.projection = new ExecutionProjection(input.editor?.document)
        this.capture(() => {
            if (input.editor) this.initial = this.projection.project(input.editor.document)
        })
    }

    private capture(record: () => void) {
        try { record() } catch { this.write() }
    }

    private add(category: AgentLogStep["category"], data: Snapshot) {
        this.write({ kind: "detail", category, ...(this.modelCall && { modelCall: this.modelCall }), data })
    }

    isolatedCall(purpose: string) {
        this.capture(() => {
            this.modelCall = ++this.nextCall
            this.isolated.add(this.modelCall)
            this.add("context", { isolated: true, purpose })
        })
    }

    // The suggested correction may be withheld or superseded. Count only
    // feedback present in the final request, never in a pre-budget template.
    private context(task: unknown, detail: Snapshot, origin: "dispatch" | "adapter") {
        const issues = object(task) && Array.isArray(task.validation) ? task.validation.length : 0
        this.add("context", {
            ...detail,
            ...(issues && { feedback: { origin, issues } }),
            context: this.projection.project(task, "", true),
        })
    }

    // The provider callback fires after projection, serialization and authorization.
    // An in-process adapter may instead supply just its input, explicitly labelled.
    request(turn: Privacy, purpose: string, context: object, tools: object) {
        let presented = false
        const onPresentation: NonNullable<WorkspaceModelOptions["onPresentation"]> = view => {
            if (presented) return
            presented = true
            this.capture(() => {
                if (privateStep(turn) || purpose === "labels" || purpose === "specialist") return this.isolatedCall(purpose)
                this.modelCall = ++this.nextCall
                const payload: unknown = JSON.parse(view.prompt)
                const { toolCatalog, finish, ...task } = object(payload) && view.protocol !== "native" ? payload : {}
                this.context(view.protocol === "native" ? payload : task, {
                    purpose, protocol: view.protocol, system: view.system,
                    tools: view.tools as Json, ...(Array.isArray(toolCatalog) && { toolCatalog: toolCatalog as Json }),
                    ...(typeof finish === "string" && { finish }),
                }, "dispatch")
            })
        }
        const adapter = () => {
            if (presented) return
            presented = true
            this.capture(() => {
                if (privateStep(turn) || purpose === "labels" || purpose === "specialist") return this.isolatedCall(purpose)
                this.modelCall = ++this.nextCall
                this.context(context, { purpose, protocol: "adapter",
                    tools: Object.keys(tools).filter(t => modelToolSchema.safeParse(t).success) }, "adapter")
            })
        }
        return { onPresentation, adapter }
    }

    private compare(tool: string, view: Json) {
        const previous = this.previous.get(tool)
        if (previous) this.add("changes", { origin: "submission", tool, previousCall: previous.call,
            changes: differences(previous.view, view) })
        this.previous.set(tool, { call: this.modelCall, view })
    }

    repair(turn: Privacy, original: Call, updated: Call, revision?: number) {
        this.capture(() => {
            if (privateStep(turn, updated.tool)) return
            const previous = this.previous.get(updated.tool)
            // Compare the actual patch base with its copy, before defaulting or compilation.
            const before = this.projection.project(original.args)
            const after = this.projection.project(updated.args)
            this.add("changes", { origin: "repair", tool: updated.tool,
                ...(revision !== undefined && { revision }), ...(previous && { previousCall: previous.call }),
                changes: differences(before, after) })
            this.previous.set(updated.tool, { call: this.modelCall, view: this.projection.project(submissionArgs(updated)) })
        })
    }

    submission(turn: Privacy, raw: unknown, rejected = false) {
        this.capture(() => {
            const tool = object(raw) && modelToolSchema.safeParse(raw.tool).data || undefined
            if (this.isolated.has(this.modelCall) || privateStep(turn, tool) || object(raw) && Array.isArray(raw.calls) &&
                raw.calls.some(c => object(c) && typeof c.tool === "string" && isolatedTools.has(c.tool))) {
                return this.add("submission", { isolated: true, ...(tool && { tool }), rejected })
            }
            const view = this.projection.project(raw)
            this.add("submission", { ...(tool && { tool }), rejected, submission: view })
            if (tool && ["propose_workspace", "check_workspace", "validate_query", "propose_sql"].includes(tool) && object(view)) {
                this.compare(tool, view.args ?? view)
            }
        })
    }

    batchStatus(step: Call, callIndex: number, ok?: boolean) {
        this.capture(() => {
            const tool = modelToolSchema.safeParse(step.tool).data
            if (tool) this.add("tool_result", { tool, callIndex, isolated: true, ...(ok !== undefined && { ok }) })
        })
    }

    tool(turn: Privacy, step: Call, result: WorkspaceToolResult<unknown>, extra: Snapshot = {}, origin = this.modelCall) {
        this.capture(() => {
            // A nested isolated specialist may have run while this tool was pending.
            this.modelCall = origin
            const tool = modelToolSchema.safeParse(step.tool).data
            if (!tool) return
            const status = { tool, ok: result.ok, ...extra }
            if (privateStep(turn, tool)) return this.add("tool_result", { ...status, isolated: true })
            const args = this.projection.project(step.args)
            this.add("tool_result", { ...status, args, ...(result.ok
                ? { result: this.projection.project(result.data, "", true) } : { code: result.code }) })
        })
    }

    diagnostic(turn: Privacy, source: string, issues: readonly unknown[], tool?: string) {
        this.capture(() => {
            const name = modelToolSchema.safeParse(tool).data
            const data = { source, ...(name && { tool: name }) }
            this.add("diagnostic", this.isolated.has(this.modelCall) || privateStep(turn, tool) ? { ...data, isolated: true, count: issues.length }
                : { ...data, issues: this.projection.project(issues, "", true) })
        })
    }

    failure(source: "model" | "turn", error: unknown) {
        this.capture(() => {
            if (!object(error) || this.reportedFailures.has(error)) return
            const detail = modelFailureDetail(error)
            if (!detail) return
            this.reportedFailures.add(error)
            this.add("diagnostic", { source, issues: [detail] })
        })
    }

    outcome(turn: Turn, result: object, document?: object) {
        this.capture(() => {
            if (privateStep(turn)) return this.add("outcome", { isolated: true })
            if (document) {
                const view = this.projection.project(document)
                this.add("changes", { origin: "draft", changes: differences(this.initial ?? {}, view) })
            }
            // A proposal can pass technical checks and still be withheld.
            // Only the separate workspace save operation has a save receipt.
            this.add("outcome", {
                draftGenerated: turn.receipts.draftGenerated, previewAvailable: !!document,
                submissions: turn.receipts.submissions,
                result: this.projection.project(result, "", true),
            })
        })
    }
}

// Compare the next public submission with the same public shape. Repair
// diagnostics above keep the exact paths the patch was allowed to change.
function submissionArgs(step: Call) {
    const { candidate, mode, independent: _independent, presentation: _presentation, checkpoint, ...rest } = step.args
    if (step.tool !== "propose_workspace" || !object(candidate)) return step.args
    const options = { ...rest, ...(checkpoint === true && { continue: true }) }
    if (mode === "operations") return { ...options, ...candidate }
    if (mode !== "create" && mode !== "replace") return step.args
    const { version: _version, ...document } = candidate
    return { ...options, [mode]: document }
}
