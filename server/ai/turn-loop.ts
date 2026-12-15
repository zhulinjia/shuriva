import { isDeepStrictEqual } from "node:util"
import type { AssistantBlock, AssistantError } from "../../shared/schemas/assistant-turn.js"
import type { Candidates } from "./candidates.js"
import { draftDiagnostics, type WorkspaceDraftDiagnostic } from "./draft-validation.js"
import type { AssistantEvidence } from "./evidence.js"
import { aiFailure, MissingModelStep, waitForGeneration } from "./failure.js"
import type { GenerationScope } from "./generation-sources.js"
import { modelStepSchema, type ModelStep } from "./schemas/model-output.js"
import { queryDatasetInputSchema } from "./schemas/workspace-tool-input.js"
import type { WorkspaceToolEvent } from "./tools/types.js"
import { TurnResults } from "./turn-results.js"
import type { WorkspaceModel } from "./workspace-model.js"
import { MAX_WORKSPACE_TOOL_CALLS, withinToolInputLimit, type WorkspaceTools } from "./workspace-tools.js"

export type TurnUsage = { requests: number; bytes: number; repair: "none" | "attempted" | "accepted" }
export type TurnOptions = {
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
    scope: GenerationScope
    candidates: Candidates
    evidence: AssistantEvidence
    signal: AbortSignal
    usage: TurnUsage
    options: TurnOptions
    check(): void
}

const MAX_SENDS = MAX_WORKSPACE_TOOL_CALLS + 1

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

async function nextStep({ model, tools, signal, check, usage }: Turn, prompt: object) {
    if (Buffer.byteLength(JSON.stringify(prompt)) > 128 * 1024) throw aiFailure("ai_context_too_large")
    const raw = await waitForGeneration(() => model.request(structuredClone(prompt), {
        signal,
        tools: tools.tools,
        beforeSend(bytes) {
            check()
            if (usage.requests >= MAX_SENDS || usage.bytes + bytes > 1024 * 1024) {
                throw aiFailure("ai_tool_budget_exhausted")
            }
            usage.requests++
            usage.bytes += bytes
        },
    }), signal)
    check()
    const step = modelStepSchema.safeParse(raw)
    if (!step.success) throw aiFailure("ai_invalid_response")
    return step.data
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
async function clarifyTable(turn: Turn, sourceId: unknown, index: number): Promise<AssistantBlock[]> {
    const { tools, evidence, scope, options, signal, check } = turn
    const args = { sourceId }
    const page = tools.run("list_datasets", args)
    if (!page.ok) {
        if (page.code === "budget_exhausted") throw aiFailure("ai_tool_budget_exhausted")
        if (page.code === "output_limit") throw aiFailure("ai_context_too_large")
        throw aiFailure("ai_invalid_tool_call")
    }
    options.onStage?.("delivery")
    await scope.assertStructureCurrent(signal)
    check()
    const catalog = evidence.block(options.session, scope, "list_datasets", args, "r" + index)
    if (!catalog?.rows.length) throw aiFailure("ai_no_progress")
    return [catalog, { kind: "question", text: "没有找到与关键词直接匹配的表。请在上方选择要查看的表，再发送原问题。", options: [] }]
}

export async function runTurn(turn: Turn) {
    const { context, scope, tools, evidence, check, signal, usage, candidates, options } = turn
    const { session, onStage } = options
    const results = new TurnResults()
    let previous: ModelStep | undefined
    let missedSearch = false
    let retryStepAt = 0
    const reads: { step: ModelStep; ref: string }[] = []
    let reuse: { tool: string; ref: string; at: number } | undefined
    let repair: { mode: string; presentation?: "live"; issues: WorkspaceDraftDiagnostic[] } | undefined
    let correction: Record<string, unknown> | undefined
    for (let index = 1; index <= MAX_SENDS; index++) {
        check()
        onStage?.("model")
        let step: ModelStep
        try {
            step = await nextStep(turn, {
                ...context, results: results.observations(), repair, queryCorrection: correction && "invalid_arguments",
                reuse: reuse?.at === index ? { tool: reuse.tool, ref: reuse.ref } : undefined,
                ...(retryStepAt === index && { missingStep: true }),
            })
        } catch (error) {
            if (!(error instanceof MissingModelStep) || retryStepAt || candidates.accepted || repair || correction ||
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
            const blocks = results.finish(step.blocks)
            if (candidates.accepted && !blocks.some((block) => block.kind === "draft")) throw aiFailure("ai_invalid_reference")
            for (const block of blocks) {
                if (block.kind === "question" && block.options.length) {
                    block.choicesRef = evidence.bindChoices(session, block.options, scope)
                }
            }
            return blocks
        }
        const { tool, args } = step
        onStage?.(tool === "propose_workspace" || tool === "query_dataset" ? "validation" : "tool")
        const liveEdit = tool === "propose_workspace" && (args.mode === "operations" || args.mode === "replace") && args.presentation === "live"
        const repeated = isDeepStrictEqual(previous, step)
        if (repeated && missedSearch && !candidates.accepted) return clarifyTable(turn, args.sourceId, index)
        if (repeated && tool === "propose_workspace" && candidates.accepted) {
            // The validated proposal is already available. Do not submit it twice.
            onStage?.("delivery")
            await scope.assertStructureCurrent(signal)
            check()
            return [candidates.accepted]
        }
        if (usage.repair === "accepted") throw aiFailure("ai_invalid_workspace")
        const prior = reads.find((entry) => isDeepStrictEqual(entry.step, step))
        if (prior) {
            // One chance per turn, within the normal send budget. Never replay tool arguments or row values.
            if (reuse || index === MAX_SENDS) throw aiFailure("ai_no_progress")
            await scope.assertStructureCurrent(signal)
            check()
            reuse = { tool, ref: prior.ref, at: index + 1 }
            continue
        }
        if (repeated) throw aiFailure("ai_no_progress")
        let result = tools.run(tool, args)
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
                const clarification = issues.find(({ code }) => code === "unconfirmed_query_value")
                if (clarification) {
                    onStage?.("delivery")
                    await scope.assertStructureCurrent(signal)
                    check()
                    return [{ kind: "question" as const, text: clarification.message, options: [] }]
                }
                if (issues.some(({ code }) => code === "unconfirmed_filter_value")) throw aiFailure("ai_unconfirmed_filter_value")
                if (tool === "query_dataset") throw queryFailure(diagnostics)
                if (diagnostics.some(({ path }) => path.includes("columns"))) throw aiFailure("ai_invalid_table_columns")
                if (tool !== "propose_workspace" || typeof args.mode !== "string" || repair || !issues.length
                    || !issues.every((issue) => issue.repairable)) throw aiFailure("ai_invalid_workspace")
                const requiredSends = liveEdit ? 1 : 2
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
        if (tool === "query_dataset" || liveEdit) {
            // A validated query or atomic live edit is complete. A second proposal cannot extend it.
            onStage?.("delivery")
            await scope.assertStructureCurrent(signal)
            check()
            if (candidates.accepted?.presentation !== "live") throw aiFailure("ai_invalid_reference")
            if (correction || repair) usage.repair = "accepted"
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
        if (["describe_workspace", "describe_dataset", "list_datasets", "list_workspace_capabilities"].includes(tool)) {
            reads.push({ step, ref })
        }
        const block = evidence.block(session, scope, tool, args, ref)
        missedSearch = tool === "list_datasets" && !!args.search && !args.cursor && block?.rows.length === 0
        results.add({
            observation: { ref, tool, data: result.data },
            draft: tool === "propose_workspace" ? candidates.accepted : undefined,
            evidence: block,
        })
    }
    throw aiFailure("ai_tool_budget_exhausted")
}
