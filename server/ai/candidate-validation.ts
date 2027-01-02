import { chartAppearanceIssues } from "./chart-config.js"
import { isDeepStrictEqual } from "node:util"
import { modelLayout } from "./layout-context.js"
import { respectsOwnership } from "./subview-plan.js"
import { recordViewBindings, viewLabels } from "../../shared/schemas/workspace-blocks/record-view.js"
import type { WorkspaceOperation } from "../workspaces/editing/schemas/operations.js"
import { mergeInsertion } from "../workspaces/editing/insertion.js"
import { validateRetainedValues } from "./chart-config.js"
import type { ActionReference } from "../../shared/schemas/action-binding.js"
import { WORKSPACE_DOCUMENT_VERSION, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import type { BindingEvidence } from "./binding-evidence.js"
import { checkDraft, type DraftRequest } from "./draft-validation.js"
import type { GenerationScope } from "./generation-sources.js"
import type { Proposal } from "./schemas/workspace-tool-input.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { draftIssue } from "./validation-feedback.js"
import { applyCountEdit } from "./workspace-count-edit.js"
import { reviewWorkspaceEdit } from "../workspaces/editing/workspace-edit.js"
import type { ConcreteEdits } from "../workspaces/editing/schemas/edit-commands.js"
import { redactFilters } from "./workspace-filter-values.js"
import type { EditTarget } from "../workspaces/editing/operations.js"
import { bindProposal, invalidTarget, losesParentConstraint, restoreBindings } from "./candidate-bindings.js"
import { restoreUntouched, type Editor } from "./candidate-editor.js"
import { verifyEvidence } from "./candidate-evidence.js"
import { bindTableView } from "./table-chart-view.js"
import { candidateIssues } from "./candidate-paths.js"

export type CandidateBlock = Extract<AssistantBlock, { kind: "draft" }>

type Context = {
    editor: Editor
    scope: GenerationScope
    evidence: BindingEvidence
    request: DraftRequest
    plan?: ConcreteEdits
    staged?: boolean
    submittedPositions?: Map<number, number>
}

// Only a scoped replay or a verified proposal may supply the inputs to checkDraft.
function prepareCandidate(context: Context, proposal: Proposal) {
    const { editor, plan, scope, evidence } = context
    const { mode, candidate, presentation } = proposal
    const { count, remainder } = editor
    if (count && (mode !== "count" || presentation)) return invalidTarget()
    // Replay against the same distinct tab labels the model addressed. In particular,
    // a move into a redacted tab must not create a second group with the marker as its name.
    const original = editor.protectedDraft
    const base = mode === "operations" && original.current?.layout
        ? { ...original, current: { ...original.current, layout: modelLayout(original.current) } } : original
    const edit = mode === "operations"
        ? reviewWorkspaceEdit(base.current, candidate, !!remainder, plan, context.staged) : undefined
    if (edit && "issue" in edit) {
        let { path } = edit.issue
        if (context.submittedPositions && typeof path[1] === "number") {
            const position = context.submittedPositions.get(path[1])
            path = position === undefined ? ["operations"] : ["operations", position, ...path.slice(2)]
        }
        const issue = draftIssue("invalid_document", path, edit.issue.reason)
        if (typeof path[1] === "number" && "layout" in edit.issue && edit.issue.layout && issue.diagnostic)
            issue.diagnostic.constraint = { layout: edit.issue.layout }
        return [issue]
    }
    const insertion = edit?.insertion
    let protectedDraft = insertion ? redactFilters(insertion.base) : base
    const previous = insertion ? undefined : editor.previous
    const { current } = protectedDraft
    let document: unknown = candidate
    let references: ActionReference[] | undefined
    let target: EditTarget | undefined
    if (mode === "create") {
        if (candidate.version !== WORKSPACE_DOCUMENT_VERSION) {
            return [draftIssue("invalid_document", ["version"], `工作台文档的 version 必须为 ${WORKSPACE_DOCUMENT_VERSION}。`)]
        }
    } else if (!current) {
        return invalidTarget()
    } else if (mode === "count") {
        if (!count) return [draftIssue("invalid_document", ["mode"], "count 仅用于当前已选定的计数卡。工作台编辑使用 operations。")]
        const patched = applyCountEdit(count, candidate)
        if ("issues" in patched) return patched.issues
        document = patched.document
    } else if (mode === "operations") {
        if (!edit) return invalidTarget()
        if (edit.unchanged) {
            return [draftIssue("invalid_document", ["operations", "unchanged"], "当前配置没有变化。", "unchanged")]
        }
        const bound = bindTableView(editor, plan, edit.target, edit.document, protectedDraft)
        if (Array.isArray(bound)) return bound
        protectedDraft = bound
        document = edit.document
        target = edit.target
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

function clarify(question: WorkspaceDraftIssue, target: EditTarget | undefined) {
    // State what the pending filter would affect. Only send counts and
    // known component kinds, never rejected expressions or titles.
    if (question.code === "unconfirmed_query_value" && target?.type === "structure" &&
        target.operations.every((op) => op.type === "query.add" || op.type === "component.add" || "nodeId" in op)) {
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

// A saved layout can temporarily lose a column. Leave that state recoverable
// while rejecting proposals that introduce or change an unusable layout.
export function hiddenLayoutIssues(document: WorkspaceDocument, before?: WorkspaceDocument) {
    const issues: WorkspaceDraftIssue[] = []
    for (const [index, component] of document.components.entries()) {
        if (component.type !== "table" || !component.recordView || !component.columns) continue
        const view = component.recordView
        const prior = before?.components.find(c => c.id === component.id)
        const retained = prior?.type === "table" && prior.queryId === component.queryId && isDeepStrictEqual(prior.recordView, view)
        for (const { field, path } of recordViewBindings(view)) {
            const column = component.columns.findIndex(c => c.hidden && c.field === field)
            if (column < 0 || retained && prior.columns?.some(p => p.hidden && p.field === field)) continue
            const reason = viewLabels[view.kind] + "的 " + path[0] + " 依赖已隐藏的列。请选择可见字段，或按用户要求显示所需列。"
            issues.push(draftIssue("invalid_binding", ["components", index, "recordView", ...path], reason),
                draftIssue("invalid_binding", ["components", index, "columns", column, "hidden"], reason))
        }
    }
    return issues
}

// This pipeline has no authority to accept a draft or change a retry budget.
export function validateCandidate(context: Context, proposal: Proposal, input: Proposal, operations?: WorkspaceOperation[]): CandidateBlock | WorkspaceDraftIssue[] {
    const prepared = prepareCandidate(context, proposal)
    if (Array.isArray(prepared)) return prepared
    const { target, insertion, references, previous, protectedDraft } = prepared
    const { current } = protectedDraft
    const { editor, scope, request } = context
    const { count, remainder } = editor
    const { mode } = proposal
    const failure = (issues: WorkspaceDraftIssue[]) => candidateIssues(input, prepared.document, operations, issues)
    const create = mode === "create"
    // A scoped filter approval follows the actual replayed owner, even when
    // the model revised its approach after declaring a different plan.
    const counts = new Set(target?.operations.flatMap(op =>
        op.type === "component.update" && Object.hasOwn(op.changes, "filters") ? [op.componentId] : []))
    const validation = checkDraft(
        prepared.document,
        create ? redactFilters(undefined) : protectedDraft,
        scope.bindings,
        request,
        count?.component.id,
        target,
        !insertion && !remainder && counts.size === 1 ? counts.values().next().value : undefined,
    )
    // A protected change remains blocked. Verify all proposed bindings and
    // literals first so normal repair happens before the user is asked.
    let checked
    if ("issues" in validation) {
        if (!validation.pending) return failure(validation.issues)
        checked = validation.pending
    } else checked = validation
    const owner = mode === "operations" && !insertion ? editor.protectedDraft.current : current
    const document = restoreBindings(checked.document, mode, owner, references, scope, target)
    if (Array.isArray(document)) return failure(document)
    if (!insertion && (mode === "replace" || target?.type === "structure") && editor.original && losesParentConstraint(editor.original, document)) {
        return failure([draftIssue("invalid_binding", ["components"], "移除联动时不能把子表同时改为独立查询。")])
    }
    const retained = create || insertion ? undefined : editor.original
    const presentationIssues = [...hiddenLayoutIssues(document, retained), ...chartAppearanceIssues(document, retained ?? null, context.plan)]
    if (presentationIssues.length) return failure(presentationIssues)
    const issues = verifyEvidence(context, document, create ? null : current, proposal, previous, retained)
    if (issues) return failure(issues)
    const question = validateRetainedValues(document, retained ?? null)
    if (question) return failure(clarify(question, target))
    if ("issues" in validation) return validation.issues
    const result = insertion ? mergeInsertion(remainder ?? editor.original, document, insertion.placement)
        : !create && remainder ? restoreUntouched(remainder, document) : document
    if (!result) return invalidTarget()
    if (!respectsOwnership(create ? undefined : remainder ?? editor.original, result)) {
        return failure([draftIssue("invalid_document", ["components"], "各业务块相互独立。请使用所属组件的明细入口，不能操作其他业务块。")])
    }
    return { kind: "draft", mode: create ? "create" : "edit", document: result, ...(create ? {} : { presentation: "live" }) }
}
