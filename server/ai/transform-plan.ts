import type { TransformExample } from "../../shared/schemas/transform-preview.js"
import type { TransformIntents } from "./transform-intents.js"
import { publicTimeCaptions } from "./time-projection.js"
import { chartFieldLabels } from "../../shared/schemas/workspace-blocks/statistic-labels.js"
import { taskRequirement } from "./display-scope.js"
import { containingSubview } from "../../shared/workspace-subviews.js"
import { randomBytes } from "node:crypto"
import { TRANSFORM_PROPOSAL_MESSAGE, type AssistantBlock, type AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import {
    transformAllowed, transformOutput, transformSpecSchema, type TransformSpec,
} from "../../shared/schemas/browser-transform.js"
import type { TransformRepairRequest } from "../../shared/schemas/transform-access.js"
import { transformCandidateSchema } from "../../shared/schemas/transform-edit.js"
import { MAX_TASK_ITEMS, type TaskProgress } from "../../shared/schemas/task-progress.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { transformKey } from "../workspaces/transform-access.js"
import { resolveBindingTable } from "../workspaces/runtime-validation.js"
import { canUseOutput } from "../datasources/access-policy.js"
import { datasourceFieldType, isDateTime } from "../datasources/field-capabilities.js"
import { automaticTransformInputs, projectedFingerprint, transformProjection } from "../workspaces/transform-policy.js"
import { aiFailure, cancellationFailure, waitForGeneration } from "./failure.js"
import { generatePrivate } from "./private-generation.js"
import { rejectedInput, parseToolInput, type Feedback } from "./validation-feedback.js"
import type { GenerationScope } from "./generation-sources.js"
import { modelSpan } from "./trace-events.js"
import type { TurnBudget } from "./model-budget.js"
import { modelStepSchema } from "./schemas/model-output.js"
import { planningTools } from "./tools/planning.js"
import { SPECIALIST_PROMPT } from "./prompt.js"
import { planTransformSchema, repairTransformSchema, scriptReasons, transformValidation, writeTransformSchema, type TransformBlock, type TransformTargetPlan } from "./schemas/transform-plan.js"
import { attemptKey } from "./turn-progress.js"
import type { TransformTickets } from "./transform-tickets.js"
import type { Turn, TurnOptions } from "./turn-state.js"
import type { WorkspaceModel } from "./workspace-model.js"

type Revision = { id: string; revision: number }
type SelectModel = (selection: AssistantTurn["aiModel"]) => WorkspaceModel
type Diagnostic = TransformRepairRequest["code"]
type Field = {
    ref: string; name: string; label?: string; type: string; output?: "text" | "number" | "either"
    existing?: true; inputOnly?: true
    previous?: Pick<TransformSpec, "scope" | "output"> & { requirement?: string }
}
type Target = { componentId: string; title: string; type: string; fields: Field[] }
type Selection = { componentId: string; spec: TransformSpec }
type PendingTransform = { componentId: string; field: string; missing: TransformBlock }
type QueuedTransform = { componentId: string; field: string; binding: string; previous?: string }
export type TransformQueue = { targets: QueuedTransform[]; after?: QueuedTransform }
type FollowUp = { queue: TransformQueue; progress: TaskProgress }
export type TransformPlan = {
    targets: Target[]
    pending(): PendingTransform | undefined
    reminders?: { componentId: string; field: string; ref: string }[]
    followUp?(): FollowUp | undefined
    intentRefs?: string[]
    propose(args: unknown): Promise<AssistantBlock | { issues: Feedback[] }>
}
type Request = {
    inspections?: Turn["inspections"]
    input: AssistantTurn; options: TurnOptions; scope: GenerationScope; signal: AbortSignal; budget: TurnBudget
    deadline: number; check: () => void; model: WorkspaceModel; selectModel: SelectModel
    tickets: Pick<TransformTickets, "available" | "issue">
    queue?: TransformQueue
    intents?: TransformIntents
    intentRefs?: string[]
    assertRevision?: (workspace?: Revision) => void
}

function scriptQueue() {
    const targets: QueuedTransform[] = []
    const seen = new Set<string>()
    function enqueue(target: QueuedTransform) {
        const key = JSON.stringify([target.componentId, target.field])
        if (seen.has(key)) return
        targets.push(target)
        seen.add(key)
    }
    return { targets, enqueue }
}

// Per-turn handles never serve as authorization. Resolve the same current projection as the runtime.
function targetsFor(document: WorkspaceDocument, scope: GenerationScope, targetId?: string,
    intents?: ReturnType<TransformIntents["read"]>, visible?: ReadonlySet<string>) {
    const targets: Target[] = []
    // Only share query facts during this synchronous scan. Each component
    // still has its own visibility, transforms and field handles.
    const bindings = new Map<WorkspaceDocument["queries"][number], {
        result: ReturnType<typeof resolveBindingTable>; allowed: Set<string>
    }>()
    const lookup = new Map<string, { field: Field; byName: Map<string, Field>; projection: ReturnType<typeof transformProjection> }>()
    const anchors = new Map<string, (field: string) => QueuedTransform>()
    for (const component of document.components) {
        if (targetId && targetId !== component.id || visible && !visible.has(component.id)) continue
        if (component.type === "table" && component.form?.standalone) continue
        if (component.type === "placeholder") continue
        const query = document.queries.find((item) => item.id === component.queryId)
        const source = query && scope.bindings.get(query.datasourceId)
        if (!query || !source) continue
        if (containingSubview(document, component)) continue
        if (component.type === "table" && component.rowsFrom && !scope.supports(source.id, "data.relatedRows")) continue
        let binding = bindings.get(query)
        if (!binding) {
            const result = resolveBindingTable(query, source)
            const allowed = new Set(query.fields.filter(field => canUseOutput(source.access, query, field, result)))
            binding = { result, allowed }
            bindings.set(query, binding)
        }
        const { result, allowed } = binding
        const projection = transformProjection(component, query, source.engine, result, field => allowed.has(field))
        anchors.set(component.id, field => {
            const previous = component.transforms?.find(t => t.target === field)
            return { componentId: component.id, field, binding: transformKey([projection.origin, query, field]),
                ...(previous && { previous: transformKey(previous) }) }
        })
        const byName = new Map<string, Field>()
        const labels = component.type === "chart" ? chartFieldLabels(component) :
            "fieldLabels" in component ? component.fieldLabels : undefined
        const fieldsForTarget = component.type === "count" ? [{ name: "count", type: "integer" }] : result.outputTable.columns
        for (const { name, type } of fieldsForTarget) {
            if (!projection.fields.has(name)) continue
            const column = component.type === "table" ? component.columns?.find((item) => item.field === name) : undefined
            if (column?.hidden) continue
            const existing = component.transforms?.find((item) => item.target === name)
            const output = transformOutput(component, name)
            const prior = existing && intents?.get(anchors.get(component.id)!(name).binding)
            const requirement = prior && prior.digest === existing?.digest ? taskRequirement(document, prior.requirement) : undefined
            let handle: string | undefined
            const field: Field = {
                name, type: datasourceFieldType(type, source.engine) ?? (isDateTime(type) ? "datetime" : "unknown"),
                get ref() {
                    if (!handle) {
                        handle = randomBytes(6).toString("base64url")
                        if (!field.inputOnly) lookup.set(handle, { field, byName, projection })
                    }
                    return handle
                },
                output,
                label: column?.label ?? labels?.find((item) => item.field === name)?.label,
                ...(existing && { existing: true, previous: { scope: existing.scope, output: existing.output, ...(requirement && { requirement }) } }),
                ...(!output && { inputOnly: true }),
            }
            byName.set(name, field)
        }
        const fields = [...byName.values()]
        if (fields.some((field) => !field.inputOnly)) targets.push({ componentId: component.id, title: component.title, type: component.type, fields })
    }
    const invalid = (key: keyof typeof transformValidation) => ({
        issues: [{ code: "invalid_transform", path: [key], reason: transformValidation[key] }],
    })
    function resolveTarget(plan: TransformTargetPlan) {
        const item = lookup.get(plan.targetRef)
        if (!item) return invalid("targetRef")
        const { projection, field, byName } = item
        if (field.output !== "either" && field.output !== plan.output) {
            return invalid("output")
        }
        const spec = transformSpecSchema.safeParse({
            version: 1, kind: "browser-js", target: field.name, scope: plan.scope, output: plan.output,
            ...(plan.fields && { fields: plan.fields }),
        }).data
        if (!spec || plan.fields?.some(name => !byName.has(name))) {
            return invalid("fields")
        }
        if (!transformAllowed(projection.target, projection.query, spec)) {
            return invalid("scope")
        }
        const instruction = taskRequirement(document, plan.requirement)
        if (!instruction) return invalid("requirement")
        const inputs = []
        for (const name of automaticTransformInputs(projection, spec.target, spec.scope, spec.fields)) {
            const metadata = byName.get(name)
            if (!metadata) return invalid("fields")
            inputs.push({ name, type: metadata.type, label: metadata.label })
        }
        // Freeze what the generator actually saw. A sibling being installed
        // in the same transaction cannot silently change the verified inputs.
        if (!spec.fields && spec.scope !== "value") spec.fields = inputs.map(input => input.name)
        projectedFingerprint(projection, spec)
        return {
            lookup: plan.lookup,
            selection: { componentId: projection.target.id, spec },
            prompt: { purpose: "write_transform", component: projection.target.type, scope: spec.scope, output: spec.output,
                existing: field.existing, ...(field.existing && { previous: field.previous, existingIntent: plan.existingIntent }),
                inputs: publicTimeCaptions(document, inputs), instruction },
        }
    }

    type Task = Extract<ReturnType<typeof resolveTarget>, { selection: Selection }>
    function resolve(args: unknown): { issues: Feedback[] } | { tasks: Task[]; sequence: QueuedTransform[] } {
        const parsed = parseToolInput(planTransformSchema, args)
        if (!parsed.success) return { issues: parsed.validation }
        const plan = parsed.data
        const tasks = []
        const seen = new Set<string>()
        for (const [index, entry] of [plan, ...plan.additional ?? []].entries()) {
            if (seen.has(entry.targetRef)) return invalid("additional")
            seen.add(entry.targetRef)
            const task = resolveTarget(entry)
            if ("issues" in task) return { issues: task.issues.map(issue => indexedIssue(issue, index)) }
            tasks.push(task)
        }
        const sequence: QueuedTransform[] = []
        for (const ref of [plan.targetRef, ...plan.nextTargetRefs ?? []]) {
            const next = lookup.get(ref)
            if (!next || sequence.length && seen.has(ref)) return invalid("nextTargetRefs")
            seen.add(ref)
            sequence.push(anchors.get(next.projection.target.id)!(next.field.name))
        }
        return { tasks, sequence }
    }
    return { targets: publicTimeCaptions(document, targets), anchors, resolve }
}

// Rebuild handles from current authorization. Neither the sealed hints nor a
// confirmed script on another field authorize a new proposal or a trial.
function currentTargets(directory: ReturnType<typeof targetsFor>, queue: TransformQueue) {
    if (queue.after) {
        const { componentId, field, binding, previous } = queue.after
        const saved = directory.anchors.get(componentId)?.(field)
        if (!saved?.previous || saved.binding !== binding || saved.previous === previous) return []
    }
    return queue.targets.flatMap(({ componentId, field, binding, previous }) => {
        const target = directory.targets.find(t => t.componentId === componentId)
        const value = target?.fields.find(f => f.name === field && !f.inputOnly)
        const current = value && directory.anchors.get(componentId)?.(field)
        return value && current?.binding === binding && current.previous === previous ? [{ componentId, field, ref: value.ref }] : []
    })
}

export function draftTransforms(turn: Turn, document: WorkspaceDocument, available: boolean,
    progress?: TaskProgress, visible?: ReadonlySet<string>): FollowUp | undefined {
    const plans = turn.pendingTransforms
    if (!plans?.length) return
    const directory = available && targetsFor(document, turn.scope, turn.targetId, undefined, visible)
    const queue = scriptQueue()
    const items = [...(progress?.items ?? [])]
    const byId = new Map(items.map(item => [item.id, item]))
    const updates = new Map<string, boolean>()
    let id = "display"
    while (byId.has(id)) id += "_"
    for (const plan of plans) {
        const task = plan.taskId ? byId.get(plan.taskId) : undefined
        const status = task?.status ?? (plan.taskId && turn.priorTaskProgress?.items.find(i => i.id === plan.taskId)?.status)
        if (status === "skipped" || status === "paused" || status === "cancelled") continue
        const key = task?.id ?? id
        const target = directory && directory.targets.find(t => t.componentId === plan.componentId)
        const allowed = !!target && target.fields.some(f => f.name === plan.field && !f.inputOnly)
        if (allowed && directory) queue.enqueue(directory.anchors.get(plan.componentId)!(plan.field))
        updates.set(key, (updates.get(key) ?? true) && allowed)
    }
    if (!updates.size) return
    // The task list holds one reminder for ungrouped fields. Its display
    // capacity must never limit the number of independently bound targets.
    const full = updates.has(id) && items.length === MAX_TASK_ITEMS
    if (updates.has(id) && !full) items.push({ id, requirement: "生成并确认显示脚本", status: "pending" })
    const reminders = items.map((item): TaskProgress["items"][number] => {
        const availableFields = updates.get(item.id)
        if (availableFields === undefined) return item
        if (!availableFields) return { ...item, status: "blocked",
            reason: available ? "无法在当前草稿中找到全部可提案的显示字段。" : "当前会话未开放显示脚本提案。",
            suggestion: "请核对字段和可用能力，或继续评估其他展示方式。" }
        return { ...item, status: "needs_input",
            reason: "草稿已包含目标字段，显示脚本尚未提案。",
            suggestion: "根据草稿中的字段生成提案，试运行后确认所需脚本。" }
    })
    return { queue: { targets: queue.targets }, progress: { ...progress, items: reminders, ...(full && { interrupted: true }) } }
}

function proposalTasks(sequence: QueuedTransform[]): FollowUp {
    const items = sequence.map((target, index): TaskProgress["items"][number] => {
        const { componentId, field } = target
        const item = { id: "transform" + (index + 1), requirement: `「${componentId.slice(0, 80)}」的「${field.slice(0, 100)}」显示脚本` }
        if (!index) return { ...item, status: "needs_input", reason: "已生成提案，尚未启用。", suggestion: "请试运行并确认。" }
        return { ...item, status: "pending", reason: "尚未生成此项提案。", suggestion: "核实已确认的修改后继续处理。" }
    })
    return { queue: { targets: sequence.slice(1), after: sequence[0] }, progress: { items, privateContext: true } }
}

function indexedIssue(issue: Feedback, index: number): Feedback {
    return index ? { ...issue, path: ["additional", index - 1, ...issue.path] } : issue
}

type SourceRequest = { inputs: { name: string }[]; output: TransformSpec["output"]; diagnostic?: Diagnostic }

async function generate(model: WorkspaceModel, prompt: SourceRequest, signal: AbortSignal, check: () => void, budget: TurnBudget,
    scope: Pick<GenerationScope, "assertStructureCurrent">, record?: TurnOptions["record"], journal?: TurnOptions["journal"]) {
    const repair = "diagnostic" in prompt
    const schema = repair ? repairTransformSchema : writeTransformSchema
    const send = model.request.bind(model)
    let retried = false
    const result = await generatePrivate("write_transform", {
        async request(validation) {
            const context = validation ? { ...prompt, validation } : prompt
            const span = modelSpan(record, "script", context)
            try {
                check()
                budget.begin(context)
                const raw = await waitForGeneration(() => send(structuredClone(context), {
                    signal, systemPrompt: SPECIALIST_PROMPT, tools: planningTools(repair ? "repairSource" : "source"), allowBatch: false, allowFinish: false,
                    maxOutputTokens: budget.remainingOutputTokens,
                    onDispatch(bytes, sizes) { span.sent(bytes, sizes); journal?.isolatedCall("script") },
                    onTokens(usage) { span.onTokens(usage); budget.tokens(usage) },
                    beforeSend(bytes) { check(); budget.reserve(bytes) },
                }), signal)
                check()
                const step = parseToolInput(modelStepSchema, raw)
                if (!step.success) throw rejectedInput(step.validation)
                if (step.data.kind !== "call" || step.data.tool !== "write_transform") throw aiFailure("ai_invalid_response")
                span.end("script", "write_transform")
                return step.data.args
            } catch (error) {
                span.end("error")
                throw error
            }
        },
        validate(raw): { source?: string; blocked?: TransformBlock; example?: TransformExample } {
            const parsed = parseToolInput(schema, raw)
            if (!parsed.success) throw rejectedInput(parsed.validation.map(issue =>
                issue.code === "custom" && issue.path[0] === "source"
                    ? { ...issue, reason: "source 必须是合法非空文本，不能含空字符或超过请求容量。" }
                    : issue))
            const { example } = parsed.data
            if (example) {
                const fields = new Set(prompt.inputs.map(input => input.name))
                if (example.inputs.some(row => Object.keys(row).length !== fields.size || Object.keys(row).some(key => !fields.has(key))))
                    throw rejectedInput([{ code: "invalid_transform", path: ["example", "inputs"],
                        reason: "合成样例每行按 inputs 列出所有且仅限当前输入字段。可以省略整个 example。" }])
                const expectedType = prompt.output === "text" ? "string" : "number"
                if (example.expected?.some(value => value !== null && typeof value !== expectedType))
                    throw rejectedInput([{ code: "invalid_transform", path: ["example", "expected"],
                        reason: "合成样例预期结果须使用当前 output 对应的标量类型或 null。" }])
            }
            return parsed.data
        },
        async recheck() { await scope.assertStructureCurrent(signal); check() },
        onRetry() {
            retried = true
            record?.({ kind: "decision", reason: "repair" })
        },
    }, budget)
    if (retried || repair) budget.usage.repair = "accepted"
    return result
}

// This closure outlives the HTTP request. Its inputs intentionally exclude the document,
// request/session objects, generated code, provider responses, row data and old credentials.
function repairContext(
    selection: Selection, prompt: SourceRequest, model: AssistantTurn["aiModel"], selectModel: SelectModel,
    revision: Revision | undefined, assertRevision: Request["assertRevision"], scope: ReturnType<GenerationScope["deferredValidation"]>,
    remaining: number, budget: TurnBudget,
) {
    const assertCurrent = () => {
        if (revision) assertRevision?.(revision)
        scope.assertScopeCurrent()
        selectModel(model)
    }
    async function repair(code: Diagnostic, signal: AbortSignal, assertSession: () => void) {
        if (remaining <= 0) throw aiFailure("ai_timeout")
        if (!budget.correct()) throw aiFailure("ai_tool_budget_exhausted")
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(Math.floor(remaining))])
        const check = () => { deadline.throwIfAborted(); assertSession(); assertCurrent() }
        try {
            check()
            await scope.assertStructureCurrent(deadline)
            const result = await generate(selectModel(model), { ...prompt, diagnostic: code }, deadline, check, budget, scope)
            check()
            if (!result.source) throw aiFailure("ai_invalid_response")
            return { ...transformCandidateSchema.parse({ ...selection, source: result.source }), ...(result.example && { example: result.example }) }
        } catch (error) {
            if (deadline.aborted) throw cancellationFailure(deadline)
            throw error
        }
    }
    return { assertCurrent, repair }
}

function scriptFeedback(blocked: TransformBlock): Feedback {
    return { code: "invalid_transform", path: ["blocked"], constraint: { transformBlocked: blocked },
        reason: scriptReasons[blocked] + "本次未生成脚本。结合已核实的结果自主评估其他可行方案，不重复相同尝试。确实无法完成时说明原因，仅询问必要信息。" }
}

export function createTransformPlan(request: Request): TransformPlan | undefined {
    const { input, options, scope, model, signal, budget, tickets } = request
    const { editor } = input
    const { onProposal, session } = options
    if (!options.transformProtocol || !onProposal || !tickets.available || !editor) return
    const intents = request.intentRefs && request.intents?.read(request.intentRefs)
    const directory = targetsFor(editor.document, scope, editor.targetComponentId, intents)
    const { targets, resolve } = directory
    if (!targets.length) return
    const check = () => {
        request.check()
        if (!tickets.available) throw aiFailure("ai_source_scope_changed")
    }
    const revision = editor.kind === "saved" ? { id: editor.workspaceId, revision: editor.revision } : undefined
    const intentRefs: string[] = []
    // Only an identical isolated request is redundant. A new plan can still
    // change the inputs or algorithm. Never retain the source or private text.
    const blocked = new Map<string, TransformBlock>()
    let pending: PendingTransform | undefined
    let followUp: FollowUp | undefined
    return {
        targets,
        pending: () => pending,
        reminders: request.queue && currentTargets(directory, request.queue),
        followUp: () => followUp,

        intentRefs,
        async propose(args) {
            check()
            pending = undefined
            const batch = resolve(args)
            if ("issues" in batch) return batch
            // No authority is issued until every member passes the same input
            // checks, private generation, and current grant verification.
            const ready = []
            for (const [index, task] of batch.tasks.entries()) {
                const { componentId, spec } = task.selection
                const dictionary = task.lookup ? request.inspections?.lookup(componentId, spec.target) : undefined
                if (task.lookup && !dictionary?.length) return { issues: [indexedIssue({
                    code: "invalid_transform", path: ["lookup"], reason: transformValidation.lookup,
                }, index)] }
                if (dictionary) {
                    spec.lookup = true
                    Object.assign(task.prompt.inputs[0]!, { lookup: true, entryCount: dictionary.length })
                }
                const prompt = { ...task.prompt, inputs: task.prompt.inputs.map(field => {
                    const evidence = request.inspections?.evidence(componentId, field.name)
                    return evidence ? { ...field, evidence } : field
                }) }
                const key = attemptKey([task.selection, prompt])
                const prior = blocked.get(key)
                const result = prior ? { blocked: prior } : await generate(model, prompt, signal, check, budget, scope, options.record, options.journal)
                check()
                if (result.blocked) {
                    pending = { componentId, field: spec.target, missing: result.blocked }
                    blocked.set(key, result.blocked)
                    return { issues: [indexedIssue(scriptFeedback(result.blocked), index)] }
                }
                const candidate = transformCandidateSchema.parse({ ...task.selection, source: result.source })
                ready.push({ task, candidate, dictionary, example: result.example })
            }
            check()
            const validated = scope.deferredValidation()
            // Keep the previous committed intent while a replacement is pending.
            // Once committed, the newer reference wins for that binding only.
            if (intents) for (const entry of intents.values()) intentRefs.push(entry.ref)
            const [first, ...additional] = ready.map(({ task, candidate, dictionary, example }) => {
                // No raw samples or structural evidence in repair tickets.
                const callbacks = repairContext(task.selection, task.prompt, input.aiModel, request.selectModel, revision,
                    request.assertRevision, validated, request.deadline - performance.now(), budget)
                const anchor = directory.anchors.get(candidate.componentId)!(candidate.spec.target)
                const note = request.intents?.remember(anchor.binding, task.prompt.instruction, candidate, dictionary)
                if (note) intentRefs.push(note.ref)
                return tickets.issue({ session, editor, candidate, dictionary, example, assertCurrent: callbacks.assertCurrent,
                    onCommitted: note?.committed,
                    async repair(code, deadline, check) {
                        const next = await callbacks.repair(code, deadline, check)
                        note?.repaired(next)
                        return next
                    },
                })
            })
            if (!first) throw aiFailure("ai_invalid_tool_call")
            onProposal(additional.length ? { ...first, additional } : first)
            if (batch.sequence.length > 1) followUp = proposalTasks(batch.sequence)
            return { kind: "text", text: TRANSFORM_PROPOSAL_MESSAGE, refs: [], privateContext: true }
        },
    }
}
