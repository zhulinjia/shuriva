import { isDeepStrictEqual } from "node:util"
import { queryDatasetInputSchema } from "./schemas/workspace-tool-input.js"
import type { TurnResults } from "./turn-results.js"
import { withinToolInputLimit } from "./workspace-tools.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { workspaceOperationsSchema } from "../workspaces/editing/schemas/operations.js"
import { draftDiagnostics, type WorkspaceDraftDiagnostic } from "./draft-validation.js"
import { aiFailure } from "./failure.js"
import { MAX_SENDS } from "./model-budget.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import type { ModelStep } from "./schemas/model-output.js"
import { describeStatement } from "./tools/propose-sql.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import type { Turn } from "./turn-loop.js"
import { prepareFieldCorrection, type FieldCorrection } from "./field-correction.js"
import { correctionFields } from "./schemas/field-correction.js"
import { nextStep } from "./turn-planning.js"

type DraftRepair = { mode: string; presentation?: "live"; issues: WorkspaceDraftDiagnostic[] }

// One correction per turn. Only the public instructions for the selected
// contract are supplied to the provider, never the prior arguments.
export type TurnRepair =
    | { kind: "draft"; feedback: DraftRepair }
    | { kind: "query"; original: Record<string, unknown> }
    | { kind: "fields"; correction: FieldCorrection }

export async function correctedStep(turn: Turn, prompt: object, repair: TurnRepair) {
    if (repair.kind === "fields") {
        const answer = await nextStep(turn, prompt, undefined, { tools: repair.correction.tools })
        turn.options.onStage?.("validation")
        if (answer.kind !== "call") throw aiFailure("ai_invalid_workspace")
        return repair.correction.apply(answer)
    }
    if (repair.kind === "query") {
        const answer = await nextStep(turn, { ...prompt, queryCorrection: "invalid_arguments" }, undefined, { tool: "query_dataset" })
        if (answer.kind !== "call" || !matchesCorrection(answer, repair.original)) throw aiFailure("ai_invalid_tool_call")
        return answer
    }
    const feedback = repair.feedback
    const answer = await nextStep(turn, { ...prompt, repair: feedback }, undefined, { tool: "propose_workspace", mode: feedback.mode })
    if (answer.kind !== "call" || answer.tool !== "propose_workspace" || answer.args.mode !== feedback.mode ||
        answer.args.presentation !== feedback.presentation) throw aiFailure("ai_invalid_workspace")
    return answer
}

type Rejection = {
    step: Extract<ModelStep, { kind: "call" }>
    issues: readonly WorkspaceDraftIssue[]
    editPlan?: EditPlan
    index: number
    terminalEdit?: boolean
}

function queryFailure(issues: readonly WorkspaceDraftDiagnostic[]) {
    const has = (key: WorkspaceDraftDiagnostic["path"][number]) => issues.some(({ path }) => path.includes(key))
    if (has("columns")) return aiFailure("ai_invalid_table_columns")
    if (has("fields")) return aiFailure("ai_query_fields_unavailable")
    if (has("controls")) return aiFailure("ai_query_control_unsupported")
    if (has("filters")) return aiFailure("ai_query_filter_invalid")
    if (has("orderBy")) return aiFailure("ai_query_order_invalid")
    return aiFailure("ai_invalid_query_plan")
}

function freshSelect({ candidates, scope }: Pick<Turn, "candidates" | "scope">, candidate: unknown): AssistantBlock[] | undefined {
    const batch = workspaceOperationsSchema.safeParse(candidate)
    const additions = batch.data?.operations.flatMap(op => op.type === "query.add" ? [op.query] : [])
    const query = additions?.length === 1 ? additions[0] : undefined
    // Only the model's fresh SELECT may be offered for manual review.
    // Never forward the restored document or any of its private values.
    if (query?.sql && !query.filters.length) {
        const { sql, datasourceId: sourceId } = query
        const statement = describeStatement(candidates.evidence.project(scope.bindings), sourceId, sql)
        if (statement.ok && statement.data.operation === "select") {
            return [{ kind: "sql", sourceId, sql, table: statement.data.table, operation: "select",
                text: "请核对 SQL 中的条件和取值。预览后可单独添加结果表，当前工作台尚未修改。" }]
        }
    }
}

export async function reviewDraftFailure(
    turn: Pick<Turn, "tools" | "usage" | "options" | "scope" | "signal" | "check" | "candidates">,
    { step: { tool, args }, issues, editPlan, index, terminalEdit }: Rejection,
): Promise<AssistantBlock[] | DraftRepair> {
    const { scope, check, signal, tools, usage, options } = turn
    if (issues.some(issue => issue.path[0] === "editPlan" && issue.path[1] === "unchanged")) {
        await scope.assertStructureCurrent(signal)
        check()
        return [{ kind: "text", refs: [], text: "本次设置与当前配置相同，未重复保存。" }]
    }
    const diagnostics = draftDiagnostics(issues)
    options.onDraftRejected?.(diagnostics, issues[0]?.rule)
    if (editPlan?.actions[0]?.kind === "other" && tool === "propose_workspace" && args.mode === "operations") {
        const batch = workspaceOperationsSchema.safeParse(args.candidate)
        if (batch.success && batch.data.operations.every((op) => op.type === "component.rename")) {
            await scope.assertStructureCurrent(signal)
            check()
            options.record?.({ kind: "decision", reason: "validation" })
            return [{ kind: "question", text: "要改的是统计里的字段显示名，还是组件的标题？现有工作台已保留。", options: [] }]
        }
    }
    if (issues.some((issue) => issue.path[0] === "editPlan" && issue.path[1] === "duplicate")) {
        await scope.assertStructureCurrent(signal)
        check()
        return [{ kind: "text", refs: [], text: "已有使用相同查询和坐标的同类型图表，未重复添加。需要相同的两张图时，可以要求复制。" }]
    }
    if (issues.some((issue) => issue.path[0] === "editPlan") &&
        (usage.repair !== "none" || !tools.remainingCalls || Math.max(index, usage.requests) + (terminalEdit ? 1 : 2) > MAX_SENDS)) {
        await scope.assertStructureCurrent(signal)
        check()
        options.record?.({ kind: "decision", reason: "validation" })
        return [{ kind: "question", text: "生成的修改会影响计划以外的内容，已保留原工作台。请说明要保留哪些组件、对哪一项做什么调整。", options: [] }]
    }
    const clarification = issues.find(({ code }) => code === "unconfirmed_query_value")
    if (clarification) {
        options.onStage?.("delivery")
        await scope.assertStructureCurrent(signal)
        check()
        if (clarification.path[2] === "sql" && tool === "propose_workspace" && args.mode === "operations") {
            const preview = freshSelect(turn, args.candidate)
            if (preview) return preview
        }
        options.record?.({ kind: "decision", reason: "validation" })
        return [{ kind: "question" as const, text: clarification.message, options: clarification.options ?? [] }]
    }
    if (issues.some(({ code }) => code === "unconfirmed_filter_value")) throw aiFailure("ai_unconfirmed_filter_value")
    if (tool === "query_dataset") throw queryFailure(diagnostics)
    if (diagnostics.some(({ path }) => path.includes("columns"))) throw aiFailure("ai_invalid_table_columns")
    if (tool !== "propose_workspace" || typeof args.mode !== "string" || usage.repair !== "none" || !issues.length
        || !issues.every((issue) => issue.repairable)) throw aiFailure("ai_invalid_workspace")
    const requiredSends = terminalEdit ? 1 : 2
    if (tools.remainingCalls < 1 || Math.max(index, usage.requests) + requiredSends > MAX_SENDS) {
        throw aiFailure("ai_tool_budget_exhausted")
    }
    check()
    await scope.assertStructureCurrent(signal)
    return { mode: args.mode, ...(args.presentation === "live" && { presentation: "live" as const }), issues: diagnostics }
}

/** Check the target and all supplied read constraints before allowing the model to fill omissions. */
export async function prepareQueryCorrection(turn: Turn, step: Rejection["step"], index: number, results: TurnResults):
    Promise<TurnRepair | { kind: "execute"; args: Record<string, unknown> }> {
    const { args } = step
    const { tools, scope, candidates, usage, signal, check } = turn
    if (usage.repair !== "none" || candidates.accepted || !Object.hasOwn(tools.tools, "query_dataset") ||
        !withinToolInputLimit(args) || (args.title !== undefined && typeof args.title !== "string")) {
        throw aiFailure("ai_invalid_tool_call")
    }
    const plan = { ...args }
    delete plan.title
    const validated = queryDatasetInputSchema.safeParse(plan)
    const { sourceId, tableName } = args
    if (typeof sourceId !== "string" || typeof tableName !== "string" ||
        (!validated.success && !correctionFields(step.tool, args, turn.context))) throw aiFailure("ai_invalid_tool_call")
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
    // Reading the first metadata page can uniquely resolve missing bindings.
    // Recompute defaults before spending a model request on any remaining errors.
    const resolved = observed ? step : tools.resolve(step)
    const ready = queryDatasetInputSchema.safeParse(resolved.args).success
    if (!validated.success && !ready) {
        const correction = await prepareFieldCorrection(turn, resolved, index)
        if (!correction) throw aiFailure("ai_invalid_tool_call")
        return { kind: "fields", correction }
    }
    turn.options.record?.({ kind: "decision", reason: "correction" })
    usage.repair = "attempted"
    return ready
        ? { kind: "execute", args: resolved.args }
        : { kind: "query", original: plan }
}

function matchesCorrection(step: ModelStep, original: Record<string, unknown>) {
    if (step.kind !== "call" || step.tool !== "query_dataset") return false
    const plan = { ...step.args }
    delete plan.title
    return isDeepStrictEqual(original, plan)
}

export async function recheckMissingPages(turn: Turn, { tool, args }: Rejection["step"],
    pages: NonNullable<WorkspaceDraftIssue["missingPages"]>) {
    const { tools, scope, usage, check, signal } = turn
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
    const result = tools.run(tool, args)
    if (result.ok) usage.repair = "accepted"
    return result
}
