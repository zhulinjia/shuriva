import { containingSubview, ownedBlocks } from "../../shared/workspace-subviews.js"
import { randomBytes } from "node:crypto"
import { TRANSFORM_PROPOSAL_MESSAGE, type AssistantBlock, type AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import {
    stableTransformGrouping, transformLimits, transformOutput, transformSpecSchema, type TransformSpec,
} from "../../shared/schemas/browser-transform.js"
import type { TransformRepairRequest } from "../../shared/schemas/transform-access.js"
import { transformCandidateSchema } from "../../shared/schemas/transform-edit.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { resolveBindingTable } from "../workspaces/runtime-validation.js"
import { canUseOutput } from "../datasources/access-policy.js"
import { datasourceFieldType } from "../datasources/field-capabilities.js"
import { automaticTransformInputs, projectedFingerprint, transformProjection } from "../workspaces/transform-policy.js"
import { aiFailure, cancellationFailure, waitForGeneration } from "./failure.js"
import type { GenerationScope } from "./generation-sources.js"
import { modelSpan } from "./trace-events.js"
import { reserveModelSend } from "./model-budget.js"
import { modelStepSchema } from "./schemas/model-output.js"
import { planningTools } from "./tools/planning.js"
import { planTransformSchema, writeTransformSchema } from "./schemas/transform-plan.js"
import type { TransformTickets } from "./transform-tickets.js"
import type { TurnOptions, TurnUsage } from "./turn-loop.js"
import type { WorkspaceModel } from "./workspace-model.js"

type Revision = { id: string; revision: number }
type SelectModel = (selection: AssistantTurn["aiModel"]) => WorkspaceModel
type Diagnostic = TransformRepairRequest["code"]
type Field = {
    ref: string; name: string; label?: string; type: string; output?: "text" | "number" | "either"
    existing?: true; hasRule?: true; inputOnly?: true
    previous?: Pick<TransformSpec, "scope" | "output">
}
type Target = { title: string; type: string; fields: Field[] }
type Selection = { componentId: string; spec: TransformSpec }
export type TransformPlan = { targets: Target[]; propose(args: unknown): Promise<AssistantBlock> }
type Request = {
    input: AssistantTurn; options: TurnOptions; scope: GenerationScope; signal: AbortSignal; usage: TurnUsage
    deadline: number; check: () => void; model: WorkspaceModel; selectModel: SelectModel
    tickets: Pick<TransformTickets, "available" | "issue">
    assertRevision?: (workspace?: Revision) => void
}

// Per-turn handles never serve as authorization. Resolve the same current projection as the runtime.
function targetsFor(document: WorkspaceDocument, scope: GenerationScope, targetId?: string) {
    const targets: Target[] = []
    const lookup = new Map<string, { field: Field; byName: Map<string, Field>; projection: ReturnType<typeof transformProjection> }>()
    const full = document.components.reduce((n, c) => n + ("transforms" in c ? c.transforms?.length ?? 0 : 0), 0) >= transformLimits.sources
    for (const component of document.components) {
        if (targetId && targetId !== component.id) continue
        if (component.type === "table" && component.form?.standalone) continue
        if (component.type === "count" || component.type === "placeholder") continue
        const query = document.queries.find((item) => item.id === component.queryId)
        const source = query && scope.bindings.get(query.datasourceId)
        if (!query || query.api || !source) continue
        if (containingSubview(document, component) || !stableTransformGrouping(component, query) ||
            component.type === "chart" && ownedBlocks(document, component.id).length) continue
        if (component.type === "table" && component.rowsFrom && !scope.supports(source.id, "data.relatedRows")) continue
        const result = resolveBindingTable(query, source)
        const projection = transformProjection(component, query, source.engine, result,
            field => canUseOutput(source.access, query, field, "script", result))
        const byName = new Map<string, Field>()
        for (const { name, type } of result.outputTable.columns) {
            if (!projection.fields.has(name) || !query.fields.includes(name)) continue
            const column = component.type === "table" ? component.columns?.find((item) => item.field === name) : undefined
            if (column?.hidden) continue
            const existing = component.transforms?.find((item) => item.target === name)
            const output = transformOutput(component, name)
            const field: Field = {
                name, type: datasourceFieldType(type, source.engine) ?? "datetime", ref: randomBytes(6).toString("base64url"),
                output,
                label: column?.label ?? ("fieldLabels" in component ? component.fieldLabels?.find((item) => item.field === name)?.label : undefined),
                ...(existing && { existing: true, previous: { scope: existing.scope, output: existing.output } }),
                ...(column?.displayPlan && { hasRule: true }),
                ...((!output || (full && !existing)) && { inputOnly: true }),
            }
            byName.set(name, field)
            if (!field.inputOnly) lookup.set(field.ref, { field, byName, projection })
        }
        const fields = [...byName.values()]
        if (fields.some((field) => !field.inputOnly)) targets.push({ title: component.title, type: component.type, fields })
    }
    function resolve(args: unknown) {
        const plan = planTransformSchema.safeParse(args).data
        if (!plan) return
        const item = lookup.get(plan.targetRef)
        if (!item) return
        const { projection, field, byName } = item
        const spec = transformSpecSchema.safeParse({
            version: 1, kind: "browser-js", target: field.name, scope: plan.scope, output: plan.output,
        }).data
        if (!spec) return
        projectedFingerprint(projection, spec, true)
        const inputs = []
        for (const name of automaticTransformInputs(projection, spec.target, spec.scope)) {
            const metadata = byName.get(name)
            if (!metadata) return
            inputs.push({ name, type: metadata.type, label: metadata.label })
        }
        return {
            previous: field.previous, intent: plan.existingIntent, discard: plan.discardEvidence,
            selection: { componentId: projection.target.id, spec },
            prompt: { purpose: "write_transform", component: projection.target.type, scope: spec.scope, output: spec.output,
                existing: field.existing, inputs },
        }
    }
    return { targets, resolve }
}

async function generate(model: WorkspaceModel, prompt: object, signal: AbortSignal, check: () => void, usage: TurnUsage, record?: TurnOptions["record"]) {
    const span = modelSpan(record, "script", prompt)
    try {
        const value = await requestScript(model, prompt, signal, check, usage, span)
        span.end("script", "write_transform")
        return value
    } catch (error) {
        span.end("error")
        throw error
    }
}

async function requestScript(model: WorkspaceModel, prompt: object, signal: AbortSignal, check: () => void, usage: TurnUsage,
    span: ReturnType<typeof modelSpan>) {
    check()
    if (!model.planEdit) throw aiFailure("ai_invalid_tool_call")
    const raw = await waitForGeneration(() => model.planEdit!(structuredClone(prompt), {
        signal,
        tools: planningTools("source"),
        onTokens: span.onTokens, onDispatch: span.sent,
        beforeSend(bytes) { check(); reserveModelSend(usage, bytes) },
    }), signal)
    check()
    const step = modelStepSchema.safeParse(raw).data
    const result = step?.kind === "call" && step.tool === "write_transform" && writeTransformSchema.safeParse(step.args).data
    if (!result) throw aiFailure("ai_invalid_response")
    return result
}

// This closure outlives the HTTP request. Its inputs intentionally exclude the document,
// request/session objects, generated code, provider responses, row data and old credentials.
function repairContext(
    selection: Selection, prompt: object, model: AssistantTurn["aiModel"], selectModel: SelectModel,
    revision: Revision | undefined, assertRevision: Request["assertRevision"], scope: ReturnType<GenerationScope["deferredValidation"]>,
    remaining: number, usage: TurnUsage,
) {
    const assertCurrent = () => {
        if (revision) assertRevision?.(revision)
        scope.assertScopeCurrent()
        selectModel(model)
    }
    async function repair(code: Diagnostic, signal: AbortSignal, assertSession: () => void) {
        if (remaining <= 0) throw aiFailure("ai_timeout")
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(Math.floor(remaining))])
        const check = () => { deadline.throwIfAborted(); assertSession(); assertCurrent() }
        try {
            check()
            await scope.assertStructureCurrent(deadline)
            const result = await generate(selectModel(model), { ...prompt, diagnostic: code }, deadline, check, usage)
            await scope.assertStructureCurrent(deadline)
            check()
            if (!result.source) throw aiFailure("ai_invalid_response")
            return transformCandidateSchema.parse({ ...selection, source: result.source })
        } catch (error) {
            if (deadline.aborted) throw cancellationFailure(deadline)
            throw error
        }
    }
    return { assertCurrent, repair }
}

export function createTransformPlan(request: Request): TransformPlan | undefined {
    const { input, options, scope, model, signal, usage, tickets } = request
    const { editor } = input
    const { onProposal, session } = options
    if (!options.transformProtocol || !onProposal || !tickets.available || !model.planEdit || !editor) return
    const { targets, resolve } = targetsFor(editor.document, scope, editor.targetComponentId)
    if (!targets.length) return
    const check = () => {
        request.check()
        if (!tickets.available) throw aiFailure("ai_source_scope_changed")
    }
    const revision = editor.kind === "saved" ? { id: editor.workspaceId, revision: editor.revision } : undefined
    return {
        targets,
        async propose(args) {
            check()
            const task = resolve(args)
            if (!task) throw aiFailure("ai_invalid_tool_call")
            if (task.previous) {
                const prior = task.previous
                const { spec } = task.selection
                const changed = prior.scope !== spec.scope || prior.output !== spec.output
                // A quoted phrase helps detect incomplete requests. It never grants
                // permission. The editor shows the actual change before activation.
                if (task.intent !== "full_replacement" ||
                    (changed && (!task.discard || !input.instruction.includes(task.discard)))) {
                    const scopeName = { value: "单个值", row: "同一行", page: "当前页" }[prior.scope]
                    const outputName = prior.output === "text" ? "文本" : "数值"
                    return { kind: "question", privateContext: true, options: [],
                        text: `原脚本按「${scopeName}」处理，返回${outputName}。我看不到旧源码。请说明想保留的完整逻辑，或明确要替换整个脚本并描述新规则。` }
                }
            }
            const prompt = { ...task.prompt, instruction: input.instruction }
            const result = await generate(model, prompt, signal, check, usage, options.record)
            await scope.assertStructureCurrent(signal)
            check()
            if (!result.source) return { kind: "question", text: result.question!, options: [], privateContext: true }
            const candidate = transformCandidateSchema.parse({ ...task.selection, source: result.source })
            const callbacks = repairContext(task.selection, prompt, input.aiModel, request.selectModel, revision,
                request.assertRevision, scope.deferredValidation(), request.deadline - performance.now(), { ...usage })
            onProposal(tickets.issue({ session, editor, candidate, ...callbacks }))
            return { kind: "text", text: TRANSFORM_PROPOSAL_MESSAGE, refs: [], privateContext: true }
        },
    }
}
