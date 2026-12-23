import { draftPropertySchema, draftRuleSchema, type DraftPath } from "../../shared/schemas/assistant-trace.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"
import { lostMetric } from "../workspaces/metric-reference.js"
import { matchesEdit, type EditTarget } from "../workspaces/editing/operations.js"
import { getWorkspaceComponentBinding, InvalidHavingOperand, resolveBindingTable, validateWorkspaceComponentBinding, validateWorkspaceBindings, type WorkspaceBindingSources } from "../workspaces/runtime-validation.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { replayPageDefaults, restoreFilters, type ProtectedChange, type redactFilters } from "./workspace-filter-values.js"

const BINDING_PROBLEM_PATHS: Record<string, readonly string[]> = {
    workspace_invalid_params: ["queries"],
    workspace_invalid_chart_binding: ["components", "yField"],
    workspace_invalid_query: ["components", "queryId"],
    workspace_source_unavailable: ["queries", "datasourceId"],
    workspace_field_unavailable: ["queries", "fields"],
    workspace_invalid_filter_operand: ["queries", "filters", "value"],
    workspace_invalid_count_filter: ["components", "filters", "value"],
    workspace_invalid_control_binding: ["components", "controls"],
    workspace_invalid_rows_binding: ["components", "rowsFrom"],
    workspace_invalid_row_binding: ["components", "rowFrom"],
}

export type WorkspaceDraftDiagnostic = { code: WorkspaceDraftIssue["code"]; path: DraftPath }

export function draftDiagnostics(issues: readonly WorkspaceDraftIssue[]): WorkspaceDraftDiagnostic[] {
    return issues.map(({ code, path }) => ({
        code,
        path: path.slice(0, 16).map(part => typeof part === "number" ? part : draftPropertySchema.safeParse(part).data ?? "*"),
    }))
}

export type DraftRequest = {
    instruction: string
    filterApproval?: readonly string[]
}

type BoundDraft = { document: WorkspaceDocument; proposed: WorkspaceDocument }
type CheckedDraft = BoundDraft | { issues: WorkspaceDraftIssue[]; pending?: BoundDraft }

export function checkDraft(
    candidate: unknown,
    redacted: ReturnType<typeof redactFilters>,
    sources: WorkspaceBindingSources,
    { filterApproval }: DraftRequest,
    targetComponentId?: string,
    target?: EditTarget,
    plannedCountId?: string,
): CheckedDraft {
    const parsed = workspaceDocumentSchema.safeParse(candidate)
    if (!parsed.success) {
        return {
            issues: parsed.error.issues.slice(0, 10).map((issue) => ({
                code: "invalid_document",
                rule: draftRuleSchema.safeParse(issue.code).data,
                path: issue.path.filter((part): part is string | number => typeof part !== "symbol"),
                message: "检查该位置的属性、值类型及引用。",
            })),
        }
    }
    // Never deliver a plausible-looking 1 from counting the single result
    // row of an ungrouped aggregate. Keep existing bindings intact.
    for (const [index, card] of parsed.data.components.entries()) {
        if (card.type !== "count") continue
        const query = parsed.data.queries.find(q => q.id === card.queryId)
        if (!query?.aggregates?.length || query.groupBy?.length) continue
        if (redacted.current?.components.some(c => c.id === card.id && c.type === "count" && c.queryId === card.queryId) &&
            redacted.current.queries.some(q => q.id === card.queryId && q.aggregates?.length && !q.groupBy?.length)) continue
        return { issues: [{ code: "invalid_binding", path: ["components", index, "count", "aggregates"],
            message: "计数卡需要明细查询，聚合结果应绑定指标卡。" }] }
    }
    if (lostMetric(redacted.current, parsed.data)) {
        return { issues: [{ code: "invalid_binding", path: ["queries", "metricId"], message: "已有指标需保留指标引用。使用其他统计口径请另建查询和组件。" }] }
    }
    if (target && (!redacted.current || !matchesEdit(redacted.current, parsed.data, target))) {
        return { issues: [{ code: "invalid_document", path: ["operations"], message: "草稿包含本次编辑目标以外的修改。" }] }
    }
    let document
    let change: ProtectedChange | undefined
    try {
        // Only a replayed removal can retire the deleted owner's private filters.
        // A batch that also adds a replacement must still preserve every token.
        const removing = target?.type === "structure" && target.operations.some((op) => op.type === "component.remove")
            && !target.operations.some((op) => op.type === "component.add" || op.type === "query.add")
        const bound = target?.type === "structure" ? replayPageDefaults(redacted, parsed.data) : redacted.values
        const values = removing ? new Map([...bound].filter(([, { kind, owner }]) =>
            (kind === "query" || kind === "having" || kind === "sql" ? parsed.data.queries : parsed.data.components).some(({ id }) => id === owner),
        )) : bound
        // A uniquely planned count may replace its own filters. This never narrows
        // validation to a single component or skips the rest of the document.
        document = workspaceDocumentSchema.parse(restoreFilters(parsed.data, values, {
            targetComponentId: targetComponentId ?? plannedCountId,
            review: pending => { change = pending },
        }))
    } catch {
        return { issues: [{ code: "invalid_filter", path: ["queries"], message: "请保留原筛选占位符与其查询、字段和运算的绑定。" }] }
    }
    try {
        if (targetComponentId) validateWorkspaceComponentBinding(getWorkspaceComponentBinding(document, targetComponentId), sources)
        else validateWorkspaceBindings(document, sources)
    } catch (error) {
        if (error instanceof InvalidHavingOperand) {
            const index = document.queries.findIndex(query => query.id === error.queryId)
            return { issues: [{ code: "invalid_binding", path: ["queries", index, "having", error.position, "value"], message: error.message }] }
        }
        const message = error instanceof ServiceError ? error.message : "检查查询、组件和数据字段的绑定。"
        const reason = error instanceof ServiceError && error.reason
        const path = reason && Object.hasOwn(BINDING_PROBLEM_PATHS, reason) ? BINDING_PROBLEM_PATHS[reason]! : []
        return { issues: [{ code: "invalid_binding", path, message,
            ...(reason === "workspace_invalid_params" && { parameterIssue: true as const }) }] }
    }
    if (change && !filterApproval?.includes(change.digest)) {
        if (change.message.length > 4096) {
            return { issues: [{ code: "invalid_filter", path: ["queries"], message: "涉及的已保存条件过多，请分批调整。" }] }
        }
        return { pending: { document, proposed: parsed.data }, issues: [{ code: "unconfirmed_query_value", path: ["queries", "filters"], message: change.message,
            filterApproval: change.digest, options: [{ label: "确认调整上述条件" }, { label: "保留原条件" }] }] }
    }
    return { document, proposed: parsed.data }
}

// The normal binding and permission checks already validate typed predicates.
// Fresh SQL with constants needs an explicit review even if copied verbatim.
export function unconfirmedSql(
    proposed: WorkspaceDocument, protectedValues: ReturnType<typeof redactFilters>["values"],
    sources: WorkspaceBindingSources,
): WorkspaceDraftIssue | undefined {
    for (const [index, query] of proposed.queries.entries()) {
        if (!query.sql || protectedValues.has(query.sql)) continue
        const { dataset } = resolveBindingTable(query, sources.get(query.datasourceId)!)
        if (dataset && (dataset.parameters.length || /\bnull\b/i.test(query.sql))) {
            return { code: "unconfirmed_query_value", path: ["queries", index, "sql"], message: "请先确认 SQL 中使用的常量和筛选值。" }
        }
    }
}
