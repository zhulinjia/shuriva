import { declarations } from "./tools/declarations.js"
import { workspaceProposalSchema } from "../../shared/schemas/workspace.js"
import { isDeepStrictEqual } from "node:util"
import { queryDatasetInputSchema, replanSchema } from "./schemas/workspace-tool-input.js"
import type { TurnResults } from "./turn-results.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { workspaceOperationsSchema } from "../workspaces/editing/schemas/operations.js"
import { draftDiagnostics, type WorkspaceDraftDiagnostic } from "./draft-validation.js"
import { aiFailure } from "./failure.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import type { ModelStep } from "./schemas/model-output.js"
import { describeStatement } from "./tools/propose-sql.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import type { Turn } from "./turn-loop.js"
import { prepareFieldCorrection, type FieldCorrection } from "./field-correction.js"
import { draftFeedback, rejectedInput, schemaFeedback, type Feedback } from "./validation-feedback.js"
import { checkDelivery } from "./turn-recovery.js"
import { nextStep } from "./turn-planning.js"

type DraftRepair = { validation: Feedback[]; mode: string; presentation?: "live"; issues: WorkspaceDraftDiagnostic[] }

// Only the public instructions for the selected
// contract are supplied to the provider, never the prior arguments.
export type TurnRepair =
    | { kind: "restart"; validation: Feedback[] }
    | { kind: "draft"; feedback: DraftRepair }
    | { kind: "resubmit"; original: Rejection["step"]; validation: Feedback[]; editable: Feedback["path"][] }
    | { kind: "fields"; correction: FieldCorrection; validation?: Feedback[] }

export async function correctedStep(turn: Turn, prompt: object, repair: TurnRepair) {
    const allowReplan = !(repair.kind === "resubmit" && repair.original.tool === "propose_business_rule")
    const context = { ...prompt, correction: allowReplan
        ? "按校验提示局部修正。需要改变其他参数或执行路径时先重新规划。缺少必要业务选择时可提问。"
        : "仅修正指定内容。若需用户做业务选择，只返回一个问题。" }
    const restart = declarations([{ name: "replan", inputSchema: replanSchema, rawInput: true,
        description: "放弃未执行的方案，从原始状态重新规划。保留本轮目标、已核实的元数据和权限边界。" }])
    const request = async (details: object, tools: FieldCorrection["tools"]) => {
        const answer = await nextStep(turn, { ...details, ...context, ...("correction" in details && { correction: details.correction }) }, undefined,
            { tools: allowReplan ? { ...tools, ...restart } : tools })
        if (answer.kind === "call" && answer.tool === "replan") {
            if (!allowReplan) throw aiFailure("ai_invalid_tool_call")
            const parsed = replanSchema.safeParse(answer.args)
            if (!parsed.success) throw rejectedInput(schemaFeedback(parsed.error))
        }
        return answer
    }
    if (repair.kind === "restart") {
        const answer = await request({ validation: repair.validation, correction: "此方案不能局部修正，请重新规划或说明缺少的信息。" }, {})
        if (answer.kind === "call" && answer.tool === "replan" ||
            answer.kind === "finish" && answer.blocks.length === 1 && answer.blocks[0]?.kind === "question") return answer
        throw aiFailure("ai_invalid_tool_call")
    }
    if (repair.kind === "resubmit") {
        const { original, validation, editable } = repair
        const answer = await request({ validation, editable,
            ...(original.tool === "query_dataset" && { queryCorrection: "invalid_arguments" }) },
            turn.tools.forStep(original.tool, typeof original.args.mode === "string" ? original.args.mode : undefined, turn.candidates.editPlan))
        if (answer.kind === "call" && answer.tool === "replan") return answer
        if (answer.kind === "finish" && answer.blocks.length === 1 && answer.blocks[0]?.kind === "question") return answer
        if (answer.kind !== "call" || answer.tool !== original.tool) throw aiFailure("ai_invalid_tool_call")
        const next = turn.tools.resolve(answer)
        const baseline = correctionBaseline(original, next, validation)
        if (!withinCorrection(baseline, next.args, editable)) throw aiFailure("ai_invalid_workspace")
        if (editable.some(path => path[0] === "orderBy") && original.args.orderBy && typeof original.args.orderBy === "object") {
            const direction = Reflect.get(original.args.orderBy, "direction")
            if ((direction === "asc" || direction === "desc") &&
                (!next.args.orderBy || typeof next.args.orderBy !== "object" || Reflect.get(next.args.orderBy, "direction") !== direction))
                throw aiFailure("ai_invalid_workspace")
        }
        return next
    }
    const required = repair.kind === "fields" ? repair.correction.tools
        : turn.tools.forStep("propose_workspace", repair.feedback.mode, turn.candidates.editPlan)
    const answer = await request({
        ...(repair.kind === "fields" && repair.validation && { validation: repair.validation }),
        ...(repair.kind === "draft" && { validation: repair.feedback.validation }),
        ...(repair.kind === "draft" && { repair: { mode: repair.feedback.mode, presentation: repair.feedback.presentation, issues: repair.feedback.issues } }),
    }, required)
    if (answer.kind === "call" && answer.tool === "replan") return answer
    if (answer.kind === "finish" && answer.blocks.length === 1 && answer.blocks[0]?.kind === "question") return answer
    if (repair.kind === "fields") {
        turn.options.onStage?.("validation")
        if (answer.kind !== "call") throw aiFailure("ai_invalid_workspace")
        return repair.correction.apply(answer)
    }
    const feedback = repair.feedback
    if (answer.kind !== "call" || answer.tool !== "propose_workspace" || answer.args.mode !== feedback.mode ||
        answer.args.presentation !== feedback.presentation) throw aiFailure("ai_invalid_workspace")
    return turn.tools.resolve(answer)
}

type Rejection = {
    step: Extract<ModelStep, { kind: "call" }>
    issues: readonly WorkspaceDraftIssue[]
    editPlan?: EditPlan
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
    const additions = batch.success ? batch.data.operations.flatMap(op => op.type === "query.add" ? [op.query] : [])
        : workspaceProposalSchema.safeParse(candidate).data?.queries
    const query = additions?.length === 1 ? additions[0] : undefined
    // Only the model's fresh SELECT may be offered for manual review.
    // Never forward the restored document or any of its private values.
    if (query?.sql && !query.filters.length && !query.orderBy && !query.offset && query.limit === 50) {
        const { sql, datasourceId: sourceId } = query
        const statement = describeStatement(candidates.evidence.project(scope.bindings), sourceId, sql)
        if (statement.ok && statement.data.operation === "select" && isDeepStrictEqual(statement.data.fields, query.fields)) {
            return [{ kind: "sql", sourceId, sql, table: statement.data.table, operation: "select",
                text: "请核对 SQL 中的条件和取值。预览后可单独添加结果表，当前工作台尚未修改。" }]
        }
    }
}

export async function reviewDraftFailure(
    turn: Pick<Turn, "tools" | "context" | "budget" | "options" | "scope" | "signal" | "check" | "candidates">,
    { step: { tool, args }, issues }: Rejection,
): Promise<AssistantBlock[] | DraftRepair | Extract<TurnRepair, { kind: "restart" }>> {
    const { scope, check, signal, tools, budget, options } = turn
    if (issues.some(issue => issue.path[0] === "editPlan" && issue.path[1] === "unchanged")) {
        await scope.assertStructureCurrent(signal)
        check()
        return [{ kind: "text", refs: [], text: "本次设置与当前配置相同，未重复保存。" }]
    }
    const diagnostics = draftDiagnostics(issues)
    options.onDraftRejected?.(diagnostics, issues[0]?.rule)
    if (issues.some((issue) => issue.path[0] === "editPlan") &&
        (!tools.remainingCalls || !budget.canCorrect)) {
        await scope.assertStructureCurrent(signal)
        check()
        options.record?.({ kind: "decision", reason: "validation" })
        return [{ kind: "question", blocked: "validation", text: "生成的修改超出本次范围，原工作台已保留。", options: [] }]
    }
    const clarification = issues.find(({ code }) => code === "unconfirmed_query_value")
    if (clarification) {
        await scope.assertStructureCurrent(signal)
        check()
        if (clarification.path[2] === "sql" && tool === "propose_workspace") {
            const preview = freshSelect(turn, args.candidate)
            if (preview) return preview
            if (tools.remainingCalls && budget.correct()) return { kind: "restart", validation: draftFeedback(issues) }
            return [{ kind: "question", blocked: "validation", text: "含常量的 SQL 需要独立预览。当前方案包含额外的查询或条件，无法完整预览，未执行。", options: [] }]
        }
        options.onStage?.("delivery")
        options.record?.({ kind: "decision", reason: "validation" })
        turn.candidates.filterQuestion = clarification.filterApproval
        return [{ kind: "question" as const, text: clarification.message, options: clarification.options ?? [] }]
    }
    if (tool === "propose_workspace" && issues.length && !issues.every(i => i.repairable) &&
        tools.remainingCalls && budget.correct()) {
        await scope.assertStructureCurrent(signal)
        check()
        return { kind: "restart", validation: draftFeedback(issues) }
    }
    // invalidParams() supplies static, user-facing constraints. Do not echo
    // arbitrary exceptions, rejected values or a provider message.
    const parameter = issues.find(issue => issue.parameterIssue)
    if (parameter && (tool === "query_dataset" || !issues.every(i => i.repairable) || !budget.canCorrect)) {
        await scope.assertStructureCurrent(signal)
        check()
        options.record?.({ kind: "decision", reason: "validation" })
        const outcome = turn.context.surface === "edit" ? "原工作台已保留。" : "尚未生成预览。"
        return [{ kind: "question", blocked: "validation", text: "生成的查询无法执行。" + parameter.message + outcome + "可以继续本页对话。", options: [] }]
    }
    if (tool === "query_dataset") throw queryFailure(diagnostics)
    if (diagnostics.some(({ path }) => path.includes("columns"))) throw aiFailure("ai_invalid_table_columns")
    if (tool !== "propose_workspace" || typeof args.mode !== "string" || !issues.length
        || !issues.every((issue) => issue.repairable)) throw aiFailure("ai_invalid_workspace")
    if (!tools.remainingCalls) budget.stop("tools")
    if (!budget.correct()) throw aiFailure("ai_invalid_workspace")
    check()
    await scope.assertStructureCurrent(signal)
    return { validation: draftFeedback(issues), mode: args.mode, ...(args.presentation === "live" && { presentation: "live" as const }), issues: diagnostics }
}

// Unknown and unavailable objects receive the same feedback. Replanning retains
// the original scope, including any explicit table or component selection.
export async function unavailableBinding(turn: Turn, step: Rejection["step"]) {
    const next = await resubmit(turn, step, [{ code: "unavailable_binding",
        path: ["tableName" in step.args ? "tableName" : "sourceId"],
        reason: "数据绑定不可用，请核对本轮授权目录中的来源、表和字段。重新规划不能扩大已选范围。" }])
    if (!next) throw aiFailure("ai_invalid_tool_call")
    turn.usage.repair = "attempted"
    return next
}

/** Check the target and all supplied read constraints before allowing the model to fill omissions. */
export async function prepareQueryCorrection(turn: Turn, step: Rejection["step"], index: number, results: TurnResults):
    Promise<TurnRepair | { kind: "execute"; args: Record<string, unknown> }> {
    const { args } = step
    const { tools, scope, candidates, usage, signal, check } = turn
    if (candidates.accepted || !Object.hasOwn(tools.tools, "query_dataset") ||
        !tools.withinInput(args)) throw aiFailure("ai_invalid_tool_call")
    const { sourceId, tableName } = args
    if (sourceId === undefined || tableName === undefined) {
        const validation = ["sourceId", "tableName"].filter(key => args[key] === undefined)
            .map(key => ({ path: [key], code: "missing_binding", reason: "从已核实的来源和表中显式选定本次读取对象。" }))
        const next = await resubmit(turn, step, validation)
        if (!next) throw aiFailure("ai_invalid_tool_call")
        usage.repair = "attempted"
        return next
    }
    if (typeof sourceId !== "string" || typeof tableName !== "string" ||
        !scope.bindings.has(sourceId) || !scope.getDataset(sourceId, tableName)) return unavailableBinding(turn, step)
    const observed = candidates.evidence.observedColumns(sourceId, tableName)?.size
    if (tools.remainingCalls < (observed ? 1 : 2)) turn.budget.stop("tools")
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
    const parsed = queryDatasetInputSchema.safeParse(resolved.args)
    if (parsed.success) {
        usage.repair = "attempted"
        return { kind: "execute", args: resolved.args }
    }
    const correction = await prepareFieldCorrection(turn, resolved)
    if (correction) {
        return { kind: "fields", correction, validation: schemaFeedback(parsed.error) }
    }
    const validation = schemaFeedback(parsed.error)
    const repair = await resubmit(turn, resolved, validation)
    if (!repair) throw aiFailure("ai_invalid_tool_call")
    usage.repair = "attempted"
    return repair
}

function correctionBaseline(original: Rejection["step"], next: Rejection["step"], validation: Feedback[]) {
    const baseline = { ...original.args }
    if (original.tool === "query_dataset") {
        // An explicitly diagnosed, mutually exclusive argument may be
        // removed. Any retained alternative must remain identical.
        for (const { code, path } of validation) {
            if (code !== "custom" || path.length !== 1) continue
            if (path[0] === "measure" && baseline.mode !== "aggregate" && next.args.measure === undefined) delete baseline.measure
            if (path[0] === "chart" && next.args.chart === undefined) delete baseline.chart
            if (path[0] === "periods" && baseline.period && baseline.periods) {
                const keep = next.args.period === undefined ? "periods" : "period"
                if (!isDeepStrictEqual(next.args[keep], baseline[keep])) throw aiFailure("ai_invalid_workspace")
                if (keep === "period") delete baseline.periods
                else delete baseline.period
            }
        }
    }
    return baseline
}

function withinCorrection(before: unknown, after: unknown, paths: Feedback["path"][]): boolean {
    if (isDeepStrictEqual(before, after)) return true
    if (!paths.length) return false
    if (paths.some(p => p.length === 0)) return after !== undefined
    if (!before || !after || typeof before !== "object" || typeof after !== "object") return false
    if (Array.isArray(before) !== Array.isArray(after) ||
        Array.isArray(before) && Array.isArray(after) && before.length !== after.length) return false
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].every(key =>
        withinCorrection(Reflect.get(before, key), Reflect.get(after, key),
            paths.filter(p => String(p[0]) === key).map(p => p.slice(1))))
}

// Reopen only diagnosed input properties. Source, destination and unrelated
// predicates stay fixed. All replacements pass the regular execution boundary.
export async function resubmit(turn: Turn, original: Rejection["step"], validation: Feedback[]): Promise<TurnRepair | undefined> {
    const editable = validation.map(v => v.path)
    const restart = original.tool === "query_dataset" && editable.some(p => p[0] === "queries" || p[0] === "components") ||
        validation.some(v => v.code !== "missing_binding" && (v.code === "unrecognized_keys" || !v.path.length ||
        v.path[0] === "candidate" && original.args.candidate !== undefined ||
        v.path.some(key => ["*", "sourceId", "tableName", "independent", "datasourceId", "version",
            "sql", "presentation"].includes(String(key)))))
    if (restart && original.tool === "propose_business_rule") return
    if (original.tool === "query_dataset" && editable.some(path => path[0] === "mode") && !original.args.mode) editable.push(["fields"])
    if (!editable.length || !turn.tools.remainingCalls || !turn.budget.correct()) return
    await checkDelivery(turn)
    turn.options.record?.({ kind: "decision", reason: "correction" })
    if (restart) return { kind: "restart", validation }
    return { kind: "resubmit", original, validation, editable }
}

export async function recheckMissingPages(turn: Turn, { args }: Rejection["step"],
    pages: NonNullable<WorkspaceDraftIssue["missingPages"]>) {
    const { tools, scope, usage, check, signal } = turn
    if (tools.remainingCalls < pages.length) turn.budget.stop("tools")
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
    const result = tools.validateCorrection(args)
    if (result.ok) usage.repair = "accepted"
    return result
}
