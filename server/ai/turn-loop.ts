import { nameFieldsSchema } from "./schemas/statistic-labels.js"
import type { TransformProposal } from "../../shared/schemas/transform-access.js"
import { planTransformSchema } from "./schemas/transform-plan.js"
import type { TransformPlan } from "./transform-plan.js"
import { MAX_SENDS, reserveModelSend } from "./model-budget.js"
import { compileStatisticLabels, type LabelTask } from "./statistic-labels.js"
import { editPlanSchema, type EditPlan } from "./schemas/edit-plan.js"
import { ServiceError } from "../errors.js"
import { isDeepStrictEqual } from "node:util"
import type { AssistantBlock, AssistantError } from "../../shared/schemas/assistant-turn.js"
import { workspaceOperationsSchema } from "../workspaces/editing/schemas/operations.js"
import type { DisplayReferences } from "./display-scope.js"
import type { PendingDisplay } from "./display-edit.js"
import type { Candidates } from "./candidates.js"
import { draftDiagnostics, type WorkspaceDraftDiagnostic } from "./draft-validation.js"
import type { AssistantEvidence } from "./evidence.js"
import { aiFailure, MissingModelStep, waitForGeneration } from "./failure.js"
import type { GenerationScope } from "./generation-sources.js"
import { metadataBatchSchema, modelStepSchema, type ModelStep } from "./schemas/model-output.js"
import { queryDatasetInputSchema } from "./schemas/workspace-tool-input.js"
import type { WorkspaceToolEvent } from "./tools/types.js"
import { metadataRead, TurnReads, type ReadDecision } from "./turn-reads.js"
import { TurnResults } from "./turn-results.js"
import type { WorkspaceModel } from "./workspace-model.js"
import { withinToolInputLimit, type WorkspaceTools } from "./workspace-tools.js"

export type TurnUsage = { requests: number; bytes: number; repair: "none" | "attempted" | "accepted"; readDecisions?: ReadDecision[] }
export type TurnOptions = {
    transformProtocol?: boolean
    onProposal?(value: TransformProposal): void
    session: string
    assertCurrent(): void
    signal?: AbortSignal
    onStage?(stage: AssistantError["stage"]): void
    onModel?(model: string): void
    onToolEvent?(event: WorkspaceToolEvent): void
    onDraftRejected?(diagnostics: readonly WorkspaceDraftDiagnostic[]): void
    onUsage?(usage: TurnUsage): void
}

type Turn = {
    model: WorkspaceModel
    tools: WorkspaceTools
    context: object
    planning?: object
    transformPlan?: TransformPlan
    displayRefs?: DisplayReferences
    pendingDisplay?: PendingDisplay
    scope: GenerationScope
    candidates: Candidates
    evidence: AssistantEvidence
    signal: AbortSignal
    usage: TurnUsage
    options: TurnOptions
    check(): void
}

/** Only a missing selected target and the display title are repairable. All read semantics must already be valid. */
async function prepareQueryCorrection(turn: Turn, args: Record<string, unknown>, index: number, results: TurnResults) {
    const { tools, scope, candidates, usage, signal, check } = turn
    if (usage.repair !== "none" || candidates.accepted || !Object.hasOwn(tools.tools, "query_dataset") ||
        !withinToolInputLimit(args) || (args.title !== undefined && typeof args.title !== "string")) {
        throw aiFailure("ai_invalid_tool_call")
    }
    const plan = { ...args }
    delete plan.title
    if (plan.sourceId === undefined) plan.sourceId = scope.target?.sourceId
    if (plan.tableName === undefined) plan.tableName = scope.target?.tableName
    const validated = queryDatasetInputSchema.safeParse(plan)
    if (!validated.success) throw aiFailure("ai_invalid_tool_call")
    const { sourceId, tableName } = validated.data
    if (!scope.bindings.has(sourceId) || !scope.getDataset(sourceId, tableName)) throw aiFailure("ai_invalid_tool_call")
    const observed = candidates.evidence.observedColumns(sourceId, tableName)?.size
    if (tools.remainingCalls < (observed ? 1 : 2) || usage.requests >= MAX_SENDS) {
        throw aiFailure("ai_tool_budget_exhausted")
    }
    check()
    await scope.assertStructureCurrent(signal)
    check()
    if (!observed) {
        // A previous turn's selection limits scope but does not supply current field evidence.
        const description = tools.run("describe_dataset", { sourceId, tableName })
        if (!description.ok) throw aiFailure(description.code === "output_limit" ? "ai_context_too_large" : "ai_invalid_tool_call")
        results.add({ observation: { ref: "r" + index, tool: "describe_dataset", data: description.data } })
    }
    usage.repair = "attempted"
    return plan
}

function matchesCorrection(step: ModelStep, original: Record<string, unknown>) {
    if (step.kind !== "call" || step.tool !== "query_dataset") return false
    const plan = { ...step.args }
    delete plan.title
    return isDeepStrictEqual(original, plan)
}

// A layout-only draft has no new data to explain. Return the checked draft
// without a second model action, preserving its original presentation mode.
function layoutOnly(candidate: unknown) {
    const parsed = workspaceOperationsSchema.safeParse(candidate)
    return parsed.success && parsed.data.operations.every((op) => op.type === "component.move" || op.type === "layout.update")
}

async function nextStep({ model, tools, signal, check, usage, transformPlan }: Turn, prompt: object, planning?: "plan" | "labels") {
    if (Buffer.byteLength(JSON.stringify(prompt)) > 128 * 1024) throw aiFailure("ai_context_too_large")
    const send = planning && model.planEdit ? model.planEdit.bind(model) : model.request.bind(model)
    const raw = await waitForGeneration(() => send(structuredClone(prompt), {
        signal,
        tools: planning === "labels" ? { name_fields: { description: "为指定字段填写显示名。", inputSchema: nameFieldsSchema } }
            : planning === "plan" ? {
                plan_workspace: { description: "只规划本轮需要的工作台变化，不执行。", inputSchema: editPlanSchema },
                ...(transformPlan && { plan_transform: {
                    description: "只为一个已有组件的私有显示脚本选择目标字段、处理范围和返回类型，不写源码，不修改工作台。",
                    inputSchema: planTransformSchema,
                } }),
            }
                : tools.tools,
        beforeSend(bytes) {
            check()
            reserveModelSend(usage, bytes)
        },
    }), signal)
    check()
    const batch = metadataBatchSchema.safeParse(raw)
    if (batch.success) return batch.data
    const step = modelStepSchema.safeParse(raw)
    if (!step.success || (step.data.kind === "finish" && step.data.blocks.filter((item) => item.kind === "question").length > 1)) {
        throw aiFailure("ai_invalid_response")
    }
    return step.data
}

function malformedModelStep(error: unknown) {
    return error instanceof ServiceError && (error.reason === "ai_invalid_response" || error.reason === "ai_invalid_tool_call")
}

async function resolvePlan(turn: Turn, prompt: object): Promise<EditPlan | { transform: unknown }> {
    let slots = false
    for (const retry of [false, true]) {
        try {
            const step = await nextStep(turn, retry ? { ...prompt, invalidPlan: slots ? "display_slots" : true } : prompt, "plan")
            await turn.scope.assertStructureCurrent(turn.signal)
            turn.check()
            if (step.kind === "call" && step.tool === "plan_transform") {
                if (!turn.transformPlan) throw aiFailure("ai_invalid_tool_call")
                return { transform: step.args }
            }
            const question = step.kind === "finish" && step.blocks.length === 1 && step.blocks[0]?.kind === "question"
                ? step.blocks[0].text : undefined
            const args = question ? { actions: [{ kind: "clarify", question }] }
                : step.kind === "call" && step.tool === "plan_workspace" ? step.args : undefined
            const plan = editPlanSchema.safeParse(args).data
            if (!plan) continue
            const kind = plan.actions[0]?.kind
            if (!turn.pendingDisplay && (kind === "clarify" || kind === "other") && turn.candidates.needsDisplaySlots()) {
                slots = true
                if (!retry) continue
                if (kind === "clarify") turn.candidates.displayQuestion = {}
            }
            return plan
        } catch (error) {
            if (!malformedModelStep(error)) throw error
            await turn.scope.assertStructureCurrent(turn.signal)
            turn.check()
        }
    }
    if (slots) turn.candidates.displayQuestion = {}
    return { actions: [{ kind: "clarify", question: "未能确定可执行的修改，原工作台已保留。请确认希望调整的组件和效果。" }] }
}

async function resolveLabels(turn: Turn, task: LabelTask) {
    for (const retry of [false, true]) {
        if (retry) turn.usage.repair = "attempted"
        try {
            const decision = await nextStep(turn, retry
                ? { ...task.prompt, repair: "请核对引用，中文翻译必须覆盖每个 ref，不能遗漏、重复或增加其他引用。" }
                : task.prompt, "labels")
            await turn.scope.assertStructureCurrent(turn.signal)
            turn.check()
            if (decision.kind !== "call" || decision.tool !== "name_fields") continue
            const compiled = compileStatisticLabels(task, decision.args)
            // A corrected name list is still pending until the proposed document passes validation.
            if (compiled) return compiled
        } catch (error) {
            if (!malformedModelStep(error)) throw error
            await turn.scope.assertStructureCurrent(turn.signal)
            turn.check()
        }
    }
    return { kind: "question" as const, text: "未能匹配统计字段和显示名，原工作台已保留。请指定要先调整的图表或指标卡。", options: [] }
}

function queryFailure(issues: readonly WorkspaceDraftDiagnostic[]) {
    const has = (key: string) => issues.some(({ path }) => path.includes(key))
    if (has("columns")) return aiFailure("ai_invalid_table_columns")
    if (has("fields")) return aiFailure("ai_query_fields_unavailable")
    if (has("controls")) return aiFailure("ai_query_control_unsupported")
    if (has("filters")) return aiFailure("ai_query_filter_invalid")
    if (has("orderBy")) return aiFailure("ai_query_order_invalid")
    return aiFailure("ai_invalid_query_plan")
}

/** A second identical miss cannot identify a table. Offer the scoped catalog without selecting a table for the user. */
function clarifyTable(turn: Turn, reads: TurnReads, sourceId: string | undefined, index: number): AssistantBlock[] {
    const { tools, evidence, scope, options } = turn
    const args = { sourceId }
    let catalog = reads.find(metadataRead("list_datasets", args))?.evidence
    if (!catalog) {
        const page = tools.run("list_datasets", args)
        if (!page.ok) {
            if (page.code === "budget_exhausted") throw aiFailure("ai_tool_budget_exhausted")
            if (page.code === "output_limit") throw aiFailure("ai_context_too_large")
            throw aiFailure("ai_invalid_tool_call")
        }
        turn.check()
        catalog = evidence.block(options.session, scope, "list_datasets", args, "r" + index)
    }
    if (!catalog?.rows.length) throw aiFailure("ai_no_progress")
    return [catalog, { kind: "question", text: "没有找到与关键词直接匹配的表。请在上方选择要查看的表，再发送原问题。", options: [] }]
}

export async function runTurn(turn: Turn): Promise<AssistantBlock[]> {
    const { context, scope, tools, evidence, check, signal, usage, candidates, options } = turn
    const { session, onStage } = options
    const results = new TurnResults()
    const reads = new TurnReads()
    const sources = scope.scopeSummary()
    const onlySource = sources.length === 1 ? sources[0]?.id : undefined
    const canEdit = Object.hasOwn(tools.tools, "describe_workspace") && Object.hasOwn(tools.tools, "query_dataset")
    let pending: ModelStep[] = []
    let editPlan
    if (turn.planning) {
        check()
        onStage?.("model")
        const plan = candidates.literalAnswer(turn.pendingDisplay) ?? await resolvePlan(turn, turn.planning)
        if ("transform" in plan) {
            if (!turn.transformPlan) throw aiFailure("ai_invalid_tool_call")
            const result = await turn.transformPlan.propose(plan.transform)
            onStage?.("delivery")
            check()
            return [result]
        }
        editPlan = plan
        if (turn.pendingDisplay?.partial && editPlan.actions[0]?.kind === "clarify") {
            candidates.displayQuestion = { partial: turn.pendingDisplay.partial }
        }
        if (editPlan.actions.some((action) => action.kind === "displayRule")) {
            onStage?.("validation")
            const result = candidates.displayEdit(editPlan, turn.displayRefs ?? new Map(), turn.pendingDisplay)
            onStage?.("delivery")
            await scope.assertStructureCurrent(signal)
            check()
            return [result]
        }
        const prepared = candidates.preparePlan(editPlan)
        const compiled = prepared?.kind === "labels" ? await resolveLabels(turn, prepared) : prepared
        if (compiled?.kind === "question" || compiled?.kind === "text") return [compiled]
        if (compiled) pending.push(compiled)
    }
    let previous: ModelStep | undefined
    let retryStepAt = 0
    let redirectAt = 0
    let repair: { mode: string; presentation?: "live"; issues: WorkspaceDraftDiagnostic[] } | undefined
    let correction: Record<string, unknown> | undefined
    for (let index = 1; index <= MAX_SENDS; index++) {
        check()
        onStage?.("model")
        let step: ModelStep
        try {
            const decision = pending.shift() ?? await nextStep(turn, {
                ...context, ...(editPlan && { editPlan }), results: results.observations(), repair, queryCorrection: correction && "invalid_arguments",
                ...(!repair && !correction && reads.prompt(MAX_SENDS - index + 1, tools.remainingCalls, canEdit, !!candidates.accepted)),
                ...(retryStepAt === index && { missingStep: true }),
                ...(redirectAt === index && { checkDestination: true }),
            })
            if (decision.kind === "metadata") {
                if (correction || repair || candidates.accepted ||
                    decision.calls.some(({ tool }) => !Object.hasOwn(tools.tools, tool))) throw aiFailure("ai_invalid_tool_call")
                pending = reads.pending(decision.calls, onlySource)
                if (pending.length > tools.remainingCalls || index + pending.length > MAX_SENDS) throw aiFailure("ai_tool_budget_exhausted")
                step = pending.shift()!
            } else step = decision
        } catch (error) {
            const malformedEdit = canEdit && error instanceof ServiceError && error.reason === "ai_invalid_response"
            if (editPlan && editPlan.actions[0]?.kind !== "other" && retryStepAt && !candidates.accepted &&
                !repair && !correction && (error instanceof MissingModelStep || malformedEdit)) {
                await scope.assertStructureCurrent(signal)
                check()
                return [{ kind: "question", text: "连续两次未收到有效的编辑方案，工作台未修改。请确认具体目标，或换个模型再试。", options: [] }]
            }
            if (!(error instanceof MissingModelStep || malformedEdit) || retryStepAt || candidates.accepted || repair || correction ||
                index >= MAX_SENDS || usage.requests >= MAX_SENDS) throw error
            check()
            await scope.assertStructureCurrent(signal)
            check()
            retryStepAt = index + 1
            continue
        }
        if (correction && !matchesCorrection(step, correction)) throw aiFailure("ai_invalid_tool_call")
        if (repair && (step.kind !== "call" || step.tool !== "propose_workspace" || step.args.mode !== repair.mode || step.args.presentation !== repair.presentation)) {
            throw aiFailure("ai_invalid_workspace")
        }
        if (step.kind === "finish") {
            onStage?.("delivery")
            await scope.assertStructureCurrent(signal)
            check()
            if (editPlan && editPlan.actions[0]?.kind !== "other" && !candidates.accepted &&
                !step.blocks.some((block) => block.kind === "question")) {
                return [{ kind: "question", text: "尚未生成可应用的修改，原工作台已保留。请确认需要调整的组件和效果。", options: [] }]
            }
            const blocks = results.finish(step.blocks)
            if (candidates.accepted && !blocks.some((block) => block.kind === "draft")) throw aiFailure("ai_invalid_reference")
            return blocks
        }
        const { tool, args } = step
        // A selected table can be used to extend an existing workspace even
        // when the tool cannot see any of its current components.
        // A standalone query is terminal and cannot be used as an intermediate probe.
        const plannedEdit = editPlan && editPlan.actions[0]?.kind !== "other"
        if (canEdit && !candidates.accepted && !repair && !correction && (plannedEdit || args.independent !== true) &&
            (tool === "query_dataset" || (tool === "propose_workspace" && args.mode === "create")) &&
            (plannedEdit || reads.inspectedWorkspace || "insertion" in context || "continuingEdit" in context)) {
            await scope.assertStructureCurrent(signal)
            check()
            if (redirectAt || usage.requests >= MAX_SENDS || index === MAX_SENDS) {
                onStage?.("delivery")
                return [{ kind: "question", text: "要在当前工作台中继续修改，还是另开一个独立查询？", options: [] }]
            }
            redirectAt = index + 1
            continue
        }
        onStage?.(tool === "propose_workspace" || tool === "query_dataset" ? "validation" : "tool")
        const liveEdit = tool === "propose_workspace" && (args.mode === "operations" || args.mode === "replace") && args.presentation === "live"
        // A complete planned edit has already passed both authorization and goal matching.
        // Do not ask for another tool decision just to cite an accepted document.
        const plannedDraft = plannedEdit && tool === "propose_workspace" && (args.mode === "operations" || args.mode === "replace")
        const terminalEdit = liveEdit || plannedDraft
        const repeated = isDeepStrictEqual(previous, step)
        if (repeated && tool === "propose_workspace" && candidates.accepted) {
            // The validated proposal is already available. Do not submit it twice.
            onStage?.("delivery")
            await scope.assertStructureCurrent(signal)
            check()
            return [candidates.accepted]
        }
        if (usage.repair === "accepted") throw aiFailure("ai_invalid_workspace")
        const read = metadataRead(tool, args, onlySource)
        const prior = reads.find(read)
        if (read && prior) {
            await scope.assertStructureCurrent(signal)
            check()
            const miss = read.search && !prior.evidence?.rows.length
            const consecutiveMiss = miss && prior.ref === "r" + (index - 1)
            const reuse = !consecutiveMiss && index < MAX_SENDS && usage.requests < MAX_SENDS && reads.remind(prior)
            const decisions = usage.readDecisions ??= []
            const decision: ReadDecision = { tool: read.tool, ref: prior.ref, action: reuse ? "reuse" : "stalled" }
            decisions.push(decision)
            if (reuse) continue
            if (candidates.accepted) throw aiFailure("ai_no_progress")
            onStage?.("delivery")
            check()
            const blocks = miss ? clarifyTable(turn, reads, read.sourceId, index) : reads.clarification(prior)
            decision.action = "clarify"
            return blocks
        }
        if (repeated) throw aiFailure("ai_no_progress")
        let result = tools.run(tool, args)
        if (!result.ok && result.code === "invalid_draft" && tool === "propose_workspace" &&
            args.mode === "operations" && !repair && !correction && usage.repair === "none") {
            const pages = result.issues?.[0]?.missingPages
            if (pages?.length) {
                if (tools.remainingCalls <= pages.length) throw aiFailure("ai_tool_budget_exhausted")
                await scope.assertStructureCurrent(signal)
                check()
                usage.repair = "attempted"
                for (const page of pages) {
                    check()
                    const read = tools.run("describe_dataset", page)
                    if (!read.ok) throw aiFailure(read.code === "output_limit" ? "ai_context_too_large" : "ai_invalid_workspace")
                }
                // Revalidate exactly the same proposal. Never ask the model to
                // replace a measure, drop a predicate or guess an alternative.
                check()
                result = tools.run(tool, args)
                if (result.ok) usage.repair = "accepted"
            }
        }
        if (!result.ok && tool === "query_dataset" && !correction && (result.code === "invalid_input" || result.code === "scope_restricted")) {
            const missingEvidence = result.code === "scope_restricted"
            correction = await prepareQueryCorrection(turn, args, index, results)
            if (!missingEvidence) continue
            // The entire plan is valid. Only server-side evidence was missing, so never ask the model to rewrite it.
            check()
            result = tools.run(tool, args)
        }
        if (!result.ok) {
            if (result.code === "invalid_draft") {
                const issues = result.issues ?? []
                const diagnostics = draftDiagnostics(issues)
                options.onDraftRejected?.(diagnostics)
                if (editPlan?.actions[0]?.kind === "other" && tool === "propose_workspace" && args.mode === "operations") {
                    const batch = workspaceOperationsSchema.safeParse(args.candidate)
                    if (batch.success && batch.data.operations.every((op) => op.type === "component.rename")) {
                        await scope.assertStructureCurrent(signal)
                        check()
                        return [{ kind: "question", text: "要改的是统计里的字段显示名，还是组件的标题？现有工作台已保留。", options: [] }]
                    }
                }
                if (issues.some((issue) => issue.path[0] === "editPlan" && issue.path[1] === "duplicate")) {
                    await scope.assertStructureCurrent(signal)
                    check()
                    return [{ kind: "text", refs: [], text: "已有使用相同查询和坐标的同类型图表，未重复添加。需要相同的两张图时，可以要求复制。" }]
                }
                if (issues.some((issue) => issue.path[0] === "editPlan") &&
                    (repair || usage.repair !== "none" || !tools.remainingCalls || Math.max(index, usage.requests) + (terminalEdit ? 1 : 2) > MAX_SENDS)) {
                    await scope.assertStructureCurrent(signal)
                    check()
                    return [{ kind: "question", text: "生成的修改会影响计划以外的内容，已保留原工作台。请说明要保留哪些组件、对哪一项做什么调整。", options: [] }]
                }
                const clarification = issues.find(({ code }) => code === "unconfirmed_query_value")
                if (clarification) {
                    onStage?.("delivery")
                    await scope.assertStructureCurrent(signal)
                    check()
                    return [{ kind: "question" as const, text: clarification.message, options: clarification.options ?? [] }]
                }
                if (issues.some(({ code }) => code === "unconfirmed_filter_value")) throw aiFailure("ai_unconfirmed_filter_value")
                if (tool === "query_dataset") throw queryFailure(diagnostics)
                if (diagnostics.some(({ path }) => path.includes("columns"))) throw aiFailure("ai_invalid_table_columns")
                if (tool !== "propose_workspace" || typeof args.mode !== "string" || repair || !issues.length
                    || !issues.every((issue) => issue.repairable)) throw aiFailure("ai_invalid_workspace")
                const requiredSends = terminalEdit ? 1 : 2
                if (tools.remainingCalls < 1 || Math.max(index, usage.requests) + requiredSends > MAX_SENDS) {
                    throw aiFailure("ai_tool_budget_exhausted")
                }
                check()
                await scope.assertStructureCurrent(signal)
                repair = { mode: args.mode, ...(args.presentation === "live" && { presentation: "live" as const }), issues: diagnostics }
                usage.repair = "attempted"
                continue
            }
            if (result.code === "budget_exhausted") throw aiFailure("ai_tool_budget_exhausted")
            if (result.code === "output_limit") throw aiFailure("ai_context_too_large")
            throw aiFailure("ai_invalid_tool_call")
        }
        const layoutDraft = tool === "propose_workspace" && args.mode === "operations" && !terminalEdit && layoutOnly(args.candidate)
        if (tool === "query_dataset" || terminalEdit || layoutDraft) {
            onStage?.("delivery")
            await scope.assertStructureCurrent(signal)
            check()
            if (!candidates.accepted || (plannedDraft && candidates.accepted.mode !== "edit") ||
                ((tool === "query_dataset" || liveEdit) && candidates.accepted.presentation !== "live")) throw aiFailure("ai_invalid_reference")
            if (usage.repair === "attempted") usage.repair = "accepted"
            return [candidates.accepted]
        }
        if (tool === "propose_workspace") {
            await scope.assertStructureCurrent(signal)
            check()
            if (repair) usage.repair = "accepted"
            repair = undefined
        }
        previous = step
        const ref = "r" + index
        const block = evidence.block(session, scope, tool, args, ref)
        reads.record(read, ref, block)
        results.add({
            observation: { ref, tool, data: result.data },
            draft: tool === "propose_workspace" ? candidates.accepted : undefined,
            evidence: block,
        })
    }
    throw aiFailure("ai_tool_budget_exhausted")
}
