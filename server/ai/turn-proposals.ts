import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { WORKSPACE_DOCUMENT_VERSION } from "../../shared/schemas/workspace.js"
import { aiFailure } from "./failure.js"
import { draftFeedback } from "./validation-feedback.js"
import type { ModelStep } from "./schemas/model-output.js"
import { proposeSqlSchema, ruleProposalSchema } from "./schemas/workspace-tool-input.js"
import { parseStatement } from "../datasources/sql/syntax.js"
import type { SqlDescription } from "./tools/propose-sql.js"
import type { WorkspaceToolResult } from "./tools/types.js"
import type { Turn } from "./turn-loop.js"

type Outcome =
    | { kind: "finish"; block: AssistantBlock }
    | { kind: "retry"; review: AssistantBlock; message: string }
    | { kind: "observe"; review?: AssistantBlock }

type Call = Extract<ModelStep, { kind: "call" }>

function operationOf(sql: unknown) {
    if (typeof sql !== "string") return
    try {
        return parseStatement(sql).type
    } catch {
        return undefined
    }
}

export function sameSqlOperation(previous: Call, step: Call) {
    if (previous.args.sourceId !== step.args.sourceId || typeof step.args.sql !== "string") return false
    if (previous.args.sql === step.args.sql) return true
    // A malformed statement cannot authorize a transition into a write proposal.
    return operationOf(step.args.sql) === (operationOf(previous.args.sql) ?? "select")
}

export async function reviewProposal(
    turn: Pick<Turn, "context" | "scope" | "budget" | "candidates" | "signal" | "check" | "options">,
    { tool, args }: Extract<ModelStep, { kind: "call" }>,
    result: WorkspaceToolResult<unknown>,
    canEdit: boolean,
): Promise<Outcome> {
    const { context, scope, budget, candidates, signal, check, options: { onStage } } = turn
    if ((tool === "propose_sql" || tool === "validate_query") && !result.ok && !candidates.accepted &&
        result.code !== "budget_exhausted" && result.code !== "output_limit") {
        const review: AssistantBlock = { kind: "question", text: result.message, options: [] }
        if (budget.stalled() || !budget.correct()) return { kind: "finish", block: review }
        return { kind: "retry", review, message: result.message }
    }
    if (tool === "propose_business_rule" && result.ok) {
        if (candidates.accepted) throw aiFailure("ai_invalid_reference")
        const rule = ruleProposalSchema.parse(args)
        await scope.assertStructureCurrent(signal)
        check()
        return { kind: "finish", block: { kind: "text", refs: [], privateContext: true,
            ruleProposal: { ...rule, ...scope.ruleOrigin(rule.sourceId, rule.tableName) },
            text: "请核对这条业务规则，确认后才会保存到数据源。" } }
    }
    if (tool === "validate_query" && result.ok) {
        const { sourceId, sql } = proposeSqlSchema.parse(args)
        const { operation, table } = result.data as SqlDescription
        const review: AssistantBlock = operation === "select"
            ? { kind: "sql", sourceId, sql, table, operation, text: "查询已校验。请核对条件后预览。" }
            : { kind: "text", refs: [], text: "已检查写入语句的结构，尚未预检、授权或执行。" }
        return { kind: "observe", review }
    }
    if (tool === "propose_sql" && result.ok) {
        if (candidates.accepted) throw aiFailure("ai_invalid_reference")
        onStage?.("validation")
        await scope.assertStructureCurrent(signal)
        check()
        const { sourceId, sql, title } = proposeSqlSchema.parse(args)
        const { table, fields, operation } = result.data as SqlDescription
        if (operation === "select" && fields && !canEdit && !("insertion" in context)) {
            const candidate = {
                version: WORKSPACE_DOCUMENT_VERSION, title: title ?? table,
                queries: [{ id: "sql", datasourceId: sourceId, table, fields, sql }],
                components: [{ type: "table", id: "result", queryId: "sql", title: title ?? table }],
            }
            const issues = candidates.propose({ mode: "create", presentation: "live", candidate })
            if (!issues.length && candidates.accepted) return { kind: "finish", block: candidates.accepted }
            if (issues.length && issues.every(i => i.repairable || i.parameterIssue) && budget.correct()) {
                const message = draftFeedback(issues).map(i => i.reason).join(" ")
                return { kind: "retry", message, review: { kind: "question", text: message, options: [] } }
            }
        }
        return { kind: "finish", block: { kind: "sql", sourceId, sql, table, operation, text: operation === "select"
            ? "查询已生成，请核对条件后预览。" : "已生成写入提案。请核对影响范围，确认前不会修改数据。" } }
    }
    return { kind: "observe" }
}
