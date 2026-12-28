import { protectContext } from "./turn-privacy.js"
import { recoveryReportIssues } from "./workspace-recovery.js"
import { stageIssues, stageProgressIssues } from "./workspace-stage.js"
import { recordProgress, reportIssues, stageCandidate } from "./task-delivery.js"
import { taskReportSchema } from "../../shared/schemas/task-progress.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { WORKSPACE_DOCUMENT_VERSION } from "../../shared/schemas/workspace.js"
import { aiFailure } from "./failure.js"
import { isDeepStrictEqual } from "node:util"
import { draftFeedback } from "./validation-feedback.js"
import { compileReadInput, sqlIssue } from "./proposal-queries.js"
import { proposeSqlSchema, validateSqlSchema } from "./schemas/workspace-tool-input.js"
import { isReadStatement, parseStatement } from "../datasources/sql/syntax.js"
import type { SqlDescription } from "./tools/propose-sql.js"
import type { WorkspaceToolResult } from "./tools/types.js"
import type { Call, Turn } from "./turn-state.js"
import { mapSourceField } from "./source-field-mapping.js"

function operationOf(sql: unknown, explicitMutation = false) {
    if (typeof sql !== "string") return
    try {
        return isReadStatement(sql) ? "select" : String(parseStatement(sql).type)
    } catch {
        // A malformed explicit mutation can only be repaired into the same verb.
        // The parser and policy checks still apply to every submitted statement.
        return explicitMutation ? /^\s*(insert|update|delete)\b/i.exec(sql)?.[1]?.toLowerCase() : undefined
    }
}

// Validation creates an observation, never a deliverable. These references and
// correction constraints exist only for the lifetime of this authorized turn.
export class SqlChecks {
    readonly #verified: { args: Call["args"]; ref: string }[] = []
    #operation?: string
    #sourceId?: string

    replan() {
        if (!this.#operation || this.#operation === "select") this.#sourceId = undefined
        // Discarding a plan never upgrades a failed read into a write.
    }

    permitted({ args }: Call) {
        if (!this.#operation) return true
        const operation = operationOf(args.sql)
        if (operation && operation !== this.#operation) return false
        // A fresh SELECT always gets its own evidence, authorization and
        // database preflight. Only a mutation repair retains its original source.
        if (this.#operation === "select") return args.destination !== "mutation"
        return !this.#sourceId || args.sourceId === this.#sourceId
    }

    prior({ tool, args }: Call) {
        return tool === "validate_query" ? this.#verified.find(check => isDeepStrictEqual(check.args, args))?.ref : undefined
    }

    verified(step: Call, ref?: string) {
        if (ref && step.tool === "validate_query") this.#verified.push({ args: step.args, ref })
        // A subsequent preflight does not change a failed proposal’s operation boundary.
    }

    restrict(turn: Turn, step: Call) {
        this.#operation ??= step.tool === "propose_sql" && step.args.destination !== "mutation" ?
            "select" : operationOf(step.args.sql, step.args.destination === "mutation") ?? "select"
        const id = step.args.sourceId
        this.#sourceId ??= typeof id === "string" && turn.scope.bindings.has(id) ? id : undefined
    }
}

export async function prepareToolResult(turn: Turn, { tool, args, stage }: Call, result: WorkspaceToolResult<unknown>): Promise<WorkspaceToolResult<unknown>> {
    if (!result.ok) return result
    if (turn.inspections) turn.inspections.dictionaries.style = turn.delivery?.dictionaryStyle
    if (tool === "update_task_progress") {
        const report = taskReportSchema.parse(args)
        const validation = reportIssues(turn, report, turn.checkpoint?.draft, true)
        if (turn.checkpoint?.stage) validation.push(...stageProgressIssues(turn, turn.checkpoint.stage, report, true))
        if (validation.length) return { ok: false, code: "invalid_input", message: "请核对进度引用。", validation }
        recordProgress(turn, report, "update")
        return result
    }
    if (tool === "inspect_field" && turn.inspections) {
        const isolated = turn.inspections.creation || (turn.delivery?.requirements.length ?? 0) > 1 ||
            turn.inspections.usesSourceDictionary(args.targetRef)
        if (!isolated) protectContext(turn)
        const inspected = await turn.inspections.inspect(result.data, turn.signal)
        turn.check()
        if (isolated && turn.inspections.active) return mapSourceField(turn, turn.inspections, inspected)
        return inspected
    }
    if (tool === "propose_workspace" || tool === "query_dataset" || tool === "apply_field_dictionary") {
        const issues = await turn.candidates.prepare(turn.signal, turn.inspections, turn.dictionaryTargets)
        if (issues.length) return { ok: false, code: "invalid_draft", message: "候选未通过查询预检。", issues }
        if (tool === "propose_workspace") {
            if (turn.checkpoint && (stage || args.checkpoint) &&
                isDeepStrictEqual(turn.checkpoint.draft.document, turn.candidates.accepted?.document)) {
                turn.candidates.accepted = undefined
                throw aiFailure("ai_no_progress")
            }
            const report = args.taskProgress ? taskReportSchema.parse(args.taskProgress) :
                turn.recovery || turn.review ? undefined : turn.taskProgress
            const validation = reportIssues(turn, report, turn.candidates.accepted)
            if (stage) validation.push(...stageProgressIssues(turn, stage, report), ...stageIssues(turn, stage))
            if (turn.recovery) validation.push(...recoveryReportIssues(turn, report))
            if (validation.length) {
                if (!turn.checkpoint && !stage) stageCandidate(turn, "validated", args)
                else turn.candidates.accepted = undefined
                return { ok: false, code: "invalid_input", message: "请核对进度引用。", validation }
            }
            recordProgress(turn, report, "draft")
        }
    }
    if ((tool === "propose_sql" || tool === "validate_query") && (result.data as SqlDescription).operation === "select") {
        const input = tool === "propose_sql" ? proposeSqlSchema.parse(args) : validateSqlSchema.parse(args)
        const { sourceId: datasourceId, sql, parameters } = input
        if ("destination" in input && input.destination === "create") {
            const label = ("title" in input && typeof input.title === "string" ? input.title : undefined) ?? (result.data as SqlDescription).table
            const candidate = {
                version: WORKSPACE_DOCUMENT_VERSION, title: label,
                queries: [{ id: "sql", datasourceId, sql, ...(parameters && { parameters }) }],
                components: [{ type: "table", id: "result", queryId: "sql", title: label }],
            }
            let issues = turn.candidates.propose({ mode: "create", presentation: "live", candidate })
            if (!issues.length) issues = await turn.candidates.prepare(turn.signal, turn.inspections)
            if (issues.length) {
                return { ok: false, code: "invalid_input", message: draftFeedback(issues)[0]!.reason, validation: draftFeedback(issues) }
            }
            turn.check()
            return result
        }
        const query = compileReadInput({ id: "sql", datasourceId, sql, parameters }, turn.candidates.evidence.project(turn.scope.bindings), [])
        let issue = "diagnostic" in query ? query : undefined
        if (!("diagnostic" in query)) {
            try {
                await turn.scope.prepareRead(query, turn.signal)
            } catch (error) {
                turn.signal.throwIfAborted()
                issue = sqlIssue(error, ["sql"], "prepare")
            }
        }
        if (issue) return { ok: false, code: "invalid_input", message: issue.message, validation: draftFeedback([issue]) }
    }
    turn.check()
    return result
}

export async function reviewSqlProposal(
    turn: Pick<Turn, "scope" | "candidates" | "signal" | "check" | "options">,
    args: Call["args"],
    result: Extract<WorkspaceToolResult<unknown>, { ok: true }>,
): Promise<AssistantBlock> {
    const { scope, candidates, signal, check, options: { onStage } } = turn
    onStage?.("validation")
    await scope.assertStructureCurrent(signal)
    check()
    const { sourceId, sql, parameters, destination } = proposeSqlSchema.parse(args)
    if (destination === "create") {
        if (!candidates.accepted || candidates.accepted.mode !== "create") throw aiFailure("ai_invalid_reference")
        return candidates.accepted
    }
    const { table, operation } = result.data as SqlDescription
    return { kind: "sql", sourceId, sql, parameters, table, operation, text: operation === "select"
        ? "查询已生成，请核对条件后预览。" : "已生成写入提案。请核对影响范围，确认前不会修改数据。" }
}
