import { respectsOwnership } from "./subview-plan.js"
import { updateProperties } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { sameComponentUpdate } from "../workspaces/editing/structure.js"
import { workspaceOperationsSchema } from "../workspaces/editing/schemas/operations.js"
import { mergeInsertion } from "../workspaces/editing/insertion.js"
import { validateRetainedValues } from "./chart-config.js"
import type { ActionReference } from "../../shared/schemas/action-binding.js"
import { WORKSPACE_DOCUMENT_VERSION, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { getWorkspaceComponentBinding } from "../workspaces/runtime-validation.js"
import type { BindingEvidence } from "./binding-evidence.js"
import { checkDraft, unconfirmedSql, type DraftRequest } from "./draft-validation.js"
import type { GenerationScope } from "./generation-sources.js"
import type { Proposal } from "./schemas/workspace-tool-input.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { applyCountEdit, prepareCountEdit } from "./workspace-count-edit.js"
import { prepareWorkspaceEdit } from "./workspace-edit.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import { redactFilters } from "./workspace-filter-values.js"
import type { EditTarget } from "../workspaces/editing/operations.js"
import { bindProposal, invalidTarget, losesParentConstraint, restoreBindings } from "./candidate-bindings.js"
import { restoreUntouched, type Editor } from "./candidate-editor.js"
import { verifyEvidence } from "./candidate-evidence.js"
import { bindTableView } from "./table-chart-view.js"

export type CandidateBlock = Extract<AssistantBlock, { kind: "draft" }>

type Context = {
    editor: Editor
    scope: GenerationScope
    evidence: BindingEvidence
    request: DraftRequest
    plan?: EditPlan
}

function countPatch({ editor, plan }: Context, current: WorkspaceDocument, candidate: Proposal["candidate"]): WorkspaceDocument | WorkspaceDraftIssue[] {
    // Some providers use the selected-card tool for a single planned KPI change.
    // The verified plan is the only source of the target, never an ID supplied in the patch.
    let targetCount = editor.count
    if (!targetCount) {
        const [action] = plan?.actions ?? []
        if (plan?.actions.length !== 1 || action?.kind !== "update" || action.aspect !== "presentation" ||
            !("kpi" in candidate) || Object.keys(candidate).some(k => k !== "title" && k !== "kpi")) return invalidTarget()
        const card = current.components.find(c => c.id === action.targetId)
        if (card?.type !== "count" || "title" in candidate && candidate.title !== card.title) return invalidTarget()
        targetCount = prepareCountEdit(current, card.id)
    }
    const result = applyCountEdit(targetCount, candidate)
    if ("issues" in result) return [...result.issues]
    return result.document
}

function rejectedOperation({ editor, plan }: Context, current: WorkspaceDocument, candidate: Proposal["candidate"]): WorkspaceDraftIssue[] {
    const action = plan?.actions.length === 1 && plan.actions[0]
    const batch = workspaceOperationsSchema.safeParse(candidate).data
    const patch = batch?.operations.length === 1 && batch.operations[0]
    if (!editor.remainder && action && action.kind === "update" && patch && patch.type === "component.update" &&
        !batch?.placement && patch.componentId === action.targetId && sameComponentUpdate(current, patch)) {
        const component = current.components.find(item => item.id === patch.componentId)
        const allowed = component ? updateProperties(component, action.aspect) : []
        const keys = Object.keys(patch.changes)
        if (!keys.length || !keys.every(key => allowed.includes(key))) {
            return [{ code: "invalid_document", path: ["editPlan"], repairable: true, message: "补丁没有对应本轮计划要求修改的属性。" }]
        }
        return [{ code: "invalid_document", path: ["editPlan", "unchanged"], message: "当前配置没有变化。" }]
    }
    return invalidTarget()
}

function checkAppend({ editor, evidence }: Context, current: WorkspaceDocument, target: EditTarget): WorkspaceDraftIssue[] | undefined {
    if (target.type === "table.columns" && target.appendFields) {
        if (editor.remainder) return invalidTarget()
        const { query } = getWorkspaceComponentBinding(current, target.componentId)
        const observed = evidence.observedColumns(query.datasourceId, query.table)
        if (!target.appendFields.every((field) => observed?.has(field))) {
            return [{ code: "invalid_binding", path: ["queries", "fields"], message: "追加列前必须先核实该表的字段。" }]
        }
    }
}

// Only a scoped replay or a verified proposal may supply the inputs to checkDraft.
function prepareCandidate(context: Context, proposal: Proposal, isolated?: WorkspaceDocument) {
    const { editor, plan, scope, evidence } = context
    const { mode, candidate, presentation } = proposal
    const { count, remainder } = editor
    if (count && (mode !== "count" || presentation)) return invalidTarget()
    const base = isolated ? redactFilters(isolated) : editor.protectedDraft
    const edit = mode === "operations"
        ? prepareWorkspaceEdit(base.current, candidate, !!remainder, plan) : undefined
    // New projections require the scoped column operation and its metadata evidence checks.
    if (plan?.actions.some((action) => action.kind === "update" && action.aspect === "appendFields") &&
        (edit?.target.type !== "table.columns" || !edit.target.appendFields?.length)) return invalidTarget()
    const insertion = edit?.insertion
    let protectedDraft = insertion ? redactFilters(insertion.base) : base
    const previous = insertion ? undefined : isolated ? new Map(isolated.queries.map(q => [q.id, q])) : editor.previous
    const { current } = protectedDraft
    let document: unknown = candidate
    let references: ActionReference[] | undefined
    let target: EditTarget | undefined
    if (mode === "create") {
        if (candidate.version !== WORKSPACE_DOCUMENT_VERSION) {
            return [{ code: "invalid_document", path: ["version"], message: `工作台文档的 version 必须为 ${WORKSPACE_DOCUMENT_VERSION}。` }] satisfies WorkspaceDraftIssue[]
        }
    } else if (!current) {
        return invalidTarget()
    } else if (mode === "count") {
        const patched = countPatch(context, current, candidate)
        if (Array.isArray(patched)) return patched
        document = patched
    } else if (mode === "operations") {
        if (!edit) return rejectedOperation(context, current, candidate)
        const bound = bindTableView(editor, plan, edit.target, edit.document, protectedDraft)
        if (Array.isArray(bound)) return bound
        protectedDraft = bound
        document = edit.document
        target = edit.target
        const issue = checkAppend(context, current, target)
        if (issue) return issue
    } else if (editor.remainder || candidate.version !== current.version) {
        return invalidTarget()
    }
    if (mode === "create" || mode === "replace") {
        const bound = bindProposal(proposal, current, scope, evidence)
        if (Array.isArray(bound)) return bound
        document = bound.document
        references = bound.references
    }
    return { document, target, insertion, references, previous, protectedDraft }
}

function clarify(question: WorkspaceDraftIssue, target: EditTarget | undefined, probe: boolean) {
    // State what the pending filter would affect. Only send counts and
    // known component kinds, never rejected expressions or titles.
    if (!probe && question.code === "unconfirmed_query_value" && target?.type === "structure" &&
        target.operations.every((op) => op.type === "query.add" || op.type === "component.add" || op.type === "layout.update")) {
        const added = target.operations.flatMap((op) => op.type === "component.add" ? [op.component.type] : [])
        const metrics = added.filter((type) => type === "metric" || type === "count").length
        const charts = added.filter((type) => type === "chart").length
        if (added.length && metrics + charts === added.length) {
            const plan = [metrics && metrics + " 个指标", charts && charts + " 张图表"].filter(Boolean).join("和")
            return [{ ...question, message: `本次准备新增 ${plan}。${question.message}` }]
        }
    }
    return [question]
}

// This pipeline has no authority to accept a draft or change a retry budget.
export function validateCandidate(context: Context, proposal: Proposal, probe = false, isolated?: WorkspaceDocument): CandidateBlock | WorkspaceDraftIssue[] {
    const prepared = prepareCandidate(context, proposal, isolated)
    if (Array.isArray(prepared)) return prepared
    const { target, insertion, references, previous, protectedDraft } = prepared
    const { current } = protectedDraft
    const { editor, plan, scope, request } = context
    const { count, remainder } = editor
    const { mode, presentation } = proposal
    const create = mode === "create"
    const plannedCounts = plan?.actions.flatMap(action =>
        action.kind === "update" && action.aspect === "countFilters" ? [action.targetId] : [])
    const validation = checkDraft(
        prepared.document,
        create ? redactFilters(undefined) : protectedDraft,
        scope.bindings,
        request,
        count?.component.id,
        target,
        !create && !insertion && !remainder && plannedCounts?.length === 1 ? plannedCounts[0] : undefined,
    )
    // A protected change remains blocked. Verify all proposed bindings and
    // literals first so normal repair happens before the user is asked.
    let checked
    if ("issues" in validation) {
        if (!validation.pending) return validation.issues
        checked = validation.pending
    } else checked = validation
    const document = restoreBindings(checked.document, mode, current, references, scope)
    if (Array.isArray(document)) return document
    if (!insertion && (mode === "replace" || target?.type === "structure") && editor.original && losesParentConstraint(editor.original, document)) {
        return [{ code: "invalid_binding", path: ["components", "rowsFrom"], message: "移除联动时不能把子表同时改为独立查询。" }]
    }
    const retained = create || insertion ? undefined : editor.original
    const issues = verifyEvidence(context, document, create ? null : current, proposal, previous, retained)
    if (issues) return issues
    const question = validateRetainedValues(document, retained ?? null) ??
        unconfirmedSql(checked.proposed, protectedDraft.values, scope.bindings)
    if (question) return clarify(question, target, probe)
    if ("issues" in validation) return validation.issues
    const result = insertion ? mergeInsertion(remainder ?? editor.original, document, insertion.placement)
        : !create && remainder ? restoreUntouched(remainder, document) : document
    if (!result) return invalidTarget()
    if (!respectsOwnership(create ? undefined : remainder ?? editor.original, result)) {
        return [{ code: "invalid_document", path: ["components"], message: "各业务块相互独立。请使用所属组件的明细入口，不能操作其他业务块。" }]
    }
    return { kind: "draft", mode: create ? "create" : "edit", document: result, ...(presentation && { presentation }) }
}

/** Check all other constraints on a disposable copy. Never return it to the caller or model. */
export function presentationProbe({ mode, candidate, presentation }: Proposal, issues: readonly WorkspaceDraftIssue[]): Proposal | undefined {
    if (mode !== "create" && mode !== "replace") return
    const copy = structuredClone(candidate)
    for (const { code, path } of issues) {
        if (code !== "invalid_document") return
        if (path.length === 1 && path[0] === "version" && mode === "create" &&
            (copy.version === undefined || copy.version === WORKSPACE_DOCUMENT_VERSION)) {
            copy.version = WORKSPACE_DOCUMENT_VERSION
            continue
        }
        const [root, index, property, position, key] = path
        if (path.length === 1 && (root === "title" || root === "description")) {
            copy[root] = "检查"
            continue
        }
        if (root !== "components" || typeof index !== "number" || !Array.isArray(copy.components)) return
        const component: unknown = copy.components[index]
        if (!component || typeof component !== "object") return
        if (path.length === 3 && (property === "title" || property === "description")) {
            Object.assign(component, { [property]: "检查" })
            continue
        }
        if (path.length !== 5 || property !== "controls" || typeof position !== "number" || key !== "label") return
        if (!("controls" in component) || !Array.isArray(component.controls)) return
        const control: unknown = component.controls[position]
        if (!control || typeof control !== "object") return
        Object.assign(control, { label: "检查" })
    }
    return { mode, candidate: copy, presentation: presentation }
}
