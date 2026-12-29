import { draftTracePath, workspaceBindingIssueSchema, type DraftPath } from "../../shared/schemas/assistant-trace.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"
import { matchesEdit, type EditTarget } from "../workspaces/editing/operations.js"
import { getWorkspaceComponentBinding, validateWorkspaceComponentBinding, validateWorkspaceBindings, type WorkspaceBindingSources } from "../workspaces/runtime-validation.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { draftIssue, draftSchemaIssues } from "./validation-feedback.js"
import { replayPageDefaults, restoreFilters, type ProtectedChange, type redactFilters } from "./workspace-filter-values.js"

const BINDING_PROBLEM_PATHS: Record<typeof workspaceBindingIssueSchema.options[number], readonly [string, ...string[]]> = {
    workspace_invalid_params: ["components"],
    workspace_invalid_chart_binding: ["components"],
    workspace_invalid_query: ["components", "queryId"],
    workspace_source_unavailable: ["queries", "datasourceId"],
    workspace_field_unavailable: ["queries"],
    workspace_invalid_filter_operand: ["queries"],
    workspace_invalid_count_filter: ["components", "filters"],
    workspace_invalid_control_binding: ["components", "controls"],
    workspace_invalid_rows_binding: ["components", "rowsFrom"],
    workspace_invalid_row_binding: ["components", "rowFrom"],
}

// Bind to the component that actually failed validation. A single rule can
// involve multiple fields, so never manufacture a leaf from the error text.
function bindingIssue(error: unknown, document: WorkspaceDocument, index: number): WorkspaceDraftIssue {
    const component = document.components[index]
    const queryIndex = component && component.type !== "placeholder"
        ? document.queries.findIndex(q => q.id === component.queryId) : -1
    const reason = error instanceof ServiceError && error.code === "invalid_input" && workspaceBindingIssueSchema.safeParse(error.reason).data
    if (!reason) {
        return draftIssue("invalid_binding", index >= 0 ? ["components", index] : [], "请核对当前授权范围内的组件、查询和字段绑定。")
    }
    // Only these validation reasons have controlled, value-free public text.
    // Driver, authorization and internal errors take the opaque branch above.
    const { message } = error
    const [root, ...tail] = BINDING_PROBLEM_PATHS[reason]
    const position = root === "queries" ? queryIndex : index
    const path = position >= 0 ? [root, position, ...tail] : [root]
    return { code: "invalid_binding", path, message, diagnostic: { code: reason, reason: message, stage: "binding" } }
}

export type WorkspaceDraftDiagnostic = { code: WorkspaceDraftIssue["code"]; path: DraftPath }

export function draftDiagnostics(issues: readonly WorkspaceDraftIssue[]): WorkspaceDraftDiagnostic[] {
    return issues.map(({ code, path }) => ({ code, path: draftTracePath(path) }))
}

export type DraftRequest = {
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
    filterOwnerId?: string,
): CheckedDraft {
    const parsed = workspaceDocumentSchema.safeParse(candidate)
    if (!parsed.success) return { issues: draftSchemaIssues(parsed.error) }
    // Never deliver a plausible-looking 1 from counting the single result
    // row of an ungrouped aggregate. Keep existing bindings intact.
    for (const [index, card] of parsed.data.components.entries()) {
        if (card.type !== "count") continue
        const query = parsed.data.queries.find(q => q.id === card.queryId)
        if (!query?.annotations?.measures?.length || query.annotations?.dimensions?.length) continue
        if (redacted.current?.components.some(c => c.id === card.id && c.type === "count" && c.queryId === card.queryId) &&
            redacted.current.queries.some(q => q.id === card.queryId && q.annotations?.measures?.length && !q.annotations?.dimensions?.length)) continue
        return { issues: [draftIssue("invalid_binding", ["components", index, "queryId"],
            "计数卡需要明细查询，聚合结果应绑定指标卡。")] }
    }
    if (target && (!redacted.current || !matchesEdit(redacted.current, parsed.data, target))) {
        return { issues: [draftIssue("invalid_document", ["operations"], "草稿包含本次编辑目标以外的修改。")] }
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
            (kind === "query" ? parsed.data.queries : parsed.data.components).some(({ id }) => id === owner),
        )) : bound
        // A single count edit may replace its own filters. This never narrows
        // validation to a single component or skips the rest of the document.
        document = workspaceDocumentSchema.parse(restoreFilters(parsed.data, values, {
            targetComponentId: targetComponentId ?? filterOwnerId,
            review: pending => { change = pending },
        }))
    } catch {
        return { issues: [draftIssue("invalid_filter", ["queries"], "请保留原筛选占位符与其查询、字段和运算的绑定。")] }
    }
    let failed = targetComponentId ? document.components.findIndex(item => item.id === targetComponentId) : -1
    try {
        if (targetComponentId) validateWorkspaceComponentBinding(getWorkspaceComponentBinding(document, targetComponentId), sources)
        else validateWorkspaceBindings(document, sources, undefined, index => { failed = index })
    } catch (error) {
        return { issues: [bindingIssue(error, document, failed)] }
    }
    if (change && !filterApproval?.includes(change.digest)) {
        if (change.message.length > 4096) {
            return { issues: [draftIssue("invalid_filter", ["queries"], "涉及的已保存条件过多，请分批调整。")] }
        }
        return { pending: { document, proposed: parsed.data }, issues: [{ code: "unconfirmed_query_value", path: ["queries", "filters"], message: change.message,
            filterApproval: change.digest, options: [{ label: "确认调整上述条件" }, { label: "保留原条件" }] }] }
    }
    return { document, proposed: parsed.data }
}
