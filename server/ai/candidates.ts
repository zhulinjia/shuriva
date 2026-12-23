import { aiFailure } from "./failure.js"
import { applyDisplayEdit, completeDisplayAction, displayFeedback, type PendingDisplay } from "./display-edit.js"
import type { DisplayReferences } from "./display-scope.js"
import { bindApiReferences } from "./api-bindings.js"
import { completeTimeGrouping, mapProposalQueries } from "./proposal-queries.js"
import { matchesDisplayEdit } from "./display-result.js"
import { planSubview, planTableColumns, respectsOwnership, scopedAction, type NameColumns } from "./subview-plan.js"
import { checkDetailBinding, checkScatterBindings, planConflict, preflightEdit } from "./edit-preflight.js"
import { isolateAppendTarget } from "../workspaces/editing/operations.js"
import { workspaceOperationsSchema, type StructureOperation, type WorkspaceOperation } from "../workspaces/editing/schemas/operations.js"
import { restoreViewRanges } from "./time-projection.js"
import { compileComposition, compilePresentation, compileRowDetail } from "./presentation-plan.js"
import { prepareStatisticLabels } from "./statistic-labels.js"
import { assertOrdinaryTransformWrite } from "../workspaces/transform-policy.js"
import { displayChanges } from "../../shared/display-plan/document.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { ServiceError } from "../errors.js"
import { getWorkspaceComponentBinding, validateWorkspaceComponentBinding } from "../workspaces/runtime-validation.js"
import { BindingEvidence } from "./binding-evidence.js"
import type { DraftRequest } from "./draft-validation.js"
import type { GenerationScope } from "./generation-sources.js"
import type { Proposal } from "./schemas/workspace-tool-input.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { isDeepStrictEqual } from "node:util"
import { additionScope, matchesAddition, missingDisplayProbe, prepareWorkspaceEdit } from "./workspace-edit.js"
import { matchesPlan } from "./edit-result.js"
import { compileViewPlan } from "./view-plan.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import { invalidTarget } from "./candidate-bindings.js"
import { mergeSubviewScope, validateEditor, type Editor } from "./candidate-editor.js"
import { presentationProbe, validateCandidate, type CandidateBlock } from "./candidate-validation.js"
import { WorkspaceTask } from "./workspace-task.js"
import { bindControls } from "./control-plan.js"

export { describeForModel, prepareEditor, publicRecordView, validateEditor } from "./candidate-editor.js"
export type { CandidateBlock } from "./candidate-validation.js"

/** Keep the candidate private. The model can only cite the result of a successful validation. */
export class Candidates {
    readonly #editor: Editor
    readonly #scope: GenerationScope
    readonly #request: DraftRequest
    readonly task: WorkspaceTask
    readonly evidence = new BindingEvidence()
    #expected?: WorkspaceDocument
    #prefix?: { operations: StructureOperation[]; base: WorkspaceDocument; concrete: EditPlan }

    get remainingPlan() {
        return this.#prefix ? this.#plan : undefined
    }
    get editPlan() {
        return this.#plan
    }
    #plan?: EditPlan
    #presentationRetry?: { baseline: WorkspaceDocument; issues: readonly WorkspaceDraftIssue[] }
    #retryScope?: ReturnType<typeof additionScope>
    accepted?: CandidateBlock
    displayQuestion?: Pick<PendingDisplay, "partial">
    filterQuestion?: string

    constructor(editor: Editor, scope: GenerationScope, request: DraftRequest) {
        this.#editor = editor
        this.#scope = scope
        this.#request = request
        this.task = new WorkspaceTask(request, scope, this.evidence, editor.protectedDraft.current ?? undefined)
    }

    restart() {
        if (this.accepted) throw aiFailure("ai_invalid_reference")
        this.#expected = undefined
        this.#prefix = undefined
        this.#plan = undefined
        this.#presentationRetry = undefined
        this.#retryScope = undefined
        this.task.restart()
    }

    displayFeedback(plan: EditPlan, refs: DisplayReferences, pending?: PendingDisplay) {
        const document = this.#editor.original
        if (document) return displayFeedback(document, plan, refs, pending)
    }

    displayEdit(plan: EditPlan, refs: DisplayReferences, pending?: PendingDisplay): AssistantBlock {
        const { original, count, remainder } = this.#editor
        const input = plan.actions[0]
        this.displayQuestion = {}
        const clarify = (text: string) => ({ kind: "question" as const, text, options: [] })
        if (!original || count || remainder || this.accepted ||
            plan.actions.length !== 1 || input?.kind !== "displayRule") {
            return clarify("这次涉及多项操作，尚未保存。请先指定要调整显示内容的一列。")
        }
        const action = completeDisplayAction(input, pending?.partial)
        if (!action) return clarify("补充内容与上轮目标不一致，请重新说明列、条件和显示文字。")
        const result = applyDisplayEdit(original, action, refs)
        if (result.kind === "question") {
            this.displayQuestion = { partial: result.partial }
            return clarify(result.text)
        }
        if (result.kind === "text") return result
        const parsed = workspaceDocumentSchema.safeParse(result.document)
        if (!parsed.success || !respectsOwnership(original, parsed.data) || !matchesDisplayEdit(original, parsed.data, action, refs)) {
            return clarify("显示条件与预期修改不一致，未保存。请确认要显示的内容和目标列。")
        }
        try {
            const binding = getWorkspaceComponentBinding(parsed.data, action.targetId)
            validateWorkspaceComponentBinding(binding, this.#scope.bindings)
        } catch (error) {
            if (error instanceof ServiceError && error.reason?.startsWith("workspace_display_")) return clarify(error.message)
            return clarify("目标列或来源已发生变化，工作台保持原样。请重新选择列。")
        }
        this.accepted = { ...result, document: parsed.data }
        return this.accepted
    }

    async editScopedBlock(plan: EditPlan, nameColumns: NameColumns): Promise<AssistantBlock> {
        const { original, remainder, count } = this.#editor
        const action = scopedAction(plan.actions)
        const clarify = { kind: "question" as const, text: "请单独指定要查看明细的图表或指标卡，保留其他组件。", options: [] }
        if (this.accepted || count || !original) return clarify
        if (!action) return plan.actions.length === 1 ? clarify :
            { ...clarify, text: "这些设置的目标不同或互相冲突，请确认要调整的表格和设置。未保存任何修改。" }
        const table = action?.kind === "tableColumns" ? await planTableColumns(original, action, nameColumns) : undefined
        if (table?.componentId) {
            const { componentId, columns } = table
            if (table.unchanged) return { kind: "text", refs: [], text: "表格已按此配置，未重复保存。" }
            this.#plan = { actions: [{ kind: "update", targetId: componentId, aspect: "columns" }] }
            this.propose({ mode: "operations", presentation: "live",
                candidate: { operations: [{ type: "table.columns", componentId, columns }] } })
            return this.accepted ?? { ...clarify, text: "列设置与当前表格不匹配，请核对目标列和格式。" }
        }
        const result = action?.kind === "subview" ? await planSubview(original, action, this.#scope, nameColumns) : table?.document
        if (!result) return { ...clarify, text: "请指定一张已有表格和它的输出列。未修改其他组件。" }
        if ("kind" in result) return result
        if (isDeepStrictEqual(result, original) && action?.kind === "tableColumns") return { kind: "text", refs: [], subviewOwnerId: action.targetId,
            text: "明细表已按此配置，未重复保存。" }
        if (validateEditor({ ...this.#editor, original: result }, this.#scope).length) {
            return { ...clarify, text: "该入口无法按当前权限读取分组明细。请确认分组字段允许筛选，并检查明细字段权限。" }
        }
        const document = remainder ? mergeSubviewScope(remainder, original, result) : result
        if (!document) return clarify
        this.accepted = { kind: "draft", mode: "edit", presentation: "live", document }
        return this.accepted
    }

    // Remove a single reference locally. Never let the model resubmit the table, its query or other actions.
    removeAction(plan: EditPlan): AssistantBlock {
        const { original, count, remainder } = this.#editor
        const [action] = plan.actions
        const clarify = { kind: "question" as const, text: "请指定一张表格和要移除的一个操作入口。原工作台已保留。", options: [] }
        if (this.accepted || count || remainder || !original?.actions ||
            plan.actions.length !== 1 || action?.kind !== "removeAction") return clarify
        const actions = original.actions.filter(binding =>
            binding.id !== action.actionId || binding.trigger.componentId !== action.targetId)
        if (actions.length !== original.actions.length - 1) return clarify
        const document = { ...original, actions }
        if (!workspaceDocumentSchema.safeParse(document).success || validateEditor({ ...this.#editor, original: document }, this.#scope).length) {
            return { ...clarify, text: "保留的绑定已变化，请先核对数据源和操作授权。" }
        }
        this.accepted = { kind: "draft", mode: "edit", presentation: "live", document }
        return this.accepted
    }

    planConflict(plan: EditPlan) {
        return planConflict(this.#editor.protectedDraft.current, plan)
    }

    planFeedback(plan: EditPlan) {
        return plan.actions.map((action, index) => {
            const path = ["actions", index]
            if (action.kind === "add" && action.count && action.count !== action.outputs.length)
                return { path: [...path, "count"], code: "output_count", reason: "count 与 outputs 的长度必须一致。" }
            if ("targetId" in action && action.targetId) {
                const item = this.task.visibleComponent(action.targetId)
                if (!item) return { path: [...path, "targetId"], code: "unknown_target", reason: "目标不可用，请引用当前可见组件编号。" }
                const query = this.task.visibleComponentQuery(action.targetId)
                if ("field" in action && typeof action.field === "string" && !query?.fields.includes(action.field))
                    return { path: [...path, "field"], code: "unknown_field", reason: "该字段不在目标查询的可见输出中，请核对字段名。" }
            }
            return { path, code: "unsupported_action", reason: "目标不支持该操作或操作组合不一致，检查组件类型、字段和可用操作。" }
        })
    }

    preparePlan(plan: EditPlan) {
        this.#plan = undefined
        this.#prefix = undefined
        this.#expected = undefined
        const { protectedDraft, remainder, count, original } = this.#editor
        if (remainder || count || !original || !protectedDraft.current) return
        const stopped = preflightEdit(protectedDraft.current, plan)
        if (stopped) return stopped
        const scatter = checkScatterBindings(original, plan, this.#scope.bindings)
        if (scatter) return scatter
        this.#plan = plan
        const labels = plan.actions.find((action) => action.kind === "labelFields")
        if (labels) {
            if (plan.actions.length !== 1) {
                return { kind: "question" as const, text: "这次是否只修改统计字段的显示名，保留其他内容？", options: [] }
            }
            return prepareStatisticLabels(protectedDraft.current, labels, this.#request.instruction)
        }
        // Tables have no chosen axes to clone. Let the normal proposal bind the
        // requested fields, then verify query identity, placement and preservation.
        const current = protectedDraft.current
        const rowDetail = plan.actions.find(action => action.kind === "addRowDetail")
        const composed = compileComposition(current, plan, this.#scope.bindings)
        if (!composed && !rowDetail && plan.actions.some(action => action.kind === "addView" &&
            current.components.some(c => c.id === action.targetId && c.type === "table"))) return
        const presentation = composed ?? (rowDetail
            ? compileRowDetail(current, plan, this.#scope.bindings) : compilePresentation(current, plan))
        if (!presentation) return compileViewPlan(protectedDraft.current, plan)
        if (presentation.kind === "call" || presentation.kind === "partial") {
            const partial = presentation.kind === "partial" ? presentation : undefined
            const edit = presentation.kind === "call" ? prepareWorkspaceEdit(original, presentation.args.candidate)
                : presentation.operations.length ? prepareWorkspaceEdit(original, { operations: presentation.operations }) : { document: original }
            if (!edit) return { kind: "question" as const, text: "这些操作无法一起应用，原工作台已保留。请确认需要调整的组件。", options: [] }
            if (rowDetail) {
                const issue = checkDetailBinding(edit.document, rowDetail.targetId, this.#scope.bindings)
                if (issue) return issue
            }
            if (partial) {
                this.#prefix = { operations: partial.operations, base: edit.document, concrete: partial.concrete }
                this.#plan = partial.pending
                return
            }
            this.#expected = edit.document
        }
        if (presentation.kind !== "partial") return presentation
    }

    propose(input: Proposal): readonly WorkspaceDraftIssue[] {
        if (this.accepted) return invalidTarget()
        const current = this.#editor.protectedDraft.current ?? undefined
        const bound = bindControls(input, current,
            () => this.evidence.project(this.#scope.bindings, input.mode === "create" ? undefined : current))
        if (bound.issue) return [bound.issue]
        let proposal = bindApiReferences(bound.proposal, this.#scope)
        if (!proposal) return [{ code: "invalid_binding", path: ["queries"], message: "接口只需填写已核实的来源、操作标识和输出字段。请移除自行附加的接口配置。" }]
        proposal = mapProposalQueries(proposal, completeTimeGrouping)
        const visible = this.#editor.remainder ? undefined : this.#editor.protectedDraft.current
        if (visible && this.#plan && proposal.mode === "operations") {
            proposal = { ...proposal, candidate: restoreViewRanges(visible, proposal.candidate, this.#plan) }
        }
        if (this.#retryScope && (proposal.mode !== "operations" || !matchesAddition(this.#retryScope, proposal.candidate, visible))) return invalidTarget()
        const batch = proposal.mode === "operations" ? workspaceOperationsSchema.safeParse(proposal.candidate).data : undefined
        if (this.#prefix) {
            if (!batch || batch.placement) return [{ code: "invalid_document", path: ["editPlan"], repairable: true,
                message: "请只提交剩余的组件设置操作。" }]
            // Providers may repeat a change already compiled from the plan, even
            // using the standalone rename syntax. Only elide identical writes.
            const { operations, concrete } = this.#prefix
            const pending = batch.operations.filter(op => {
                if (op.type === "component.rename") {
                    return !concrete.actions.some(a => a.kind === "rename" && a.targetId === op.componentId && a.title === op.title)
                }
                return !operations.some(prior => isDeepStrictEqual(prior, op))
            })
            if (!pending.length) return invalidTarget()
            proposal = { ...proposal, candidate: { operations: [...operations, ...pending] } }
        }
        // Rebind the private filter tokens on a server-built baseline before replay.
        const op = batch?.operations.length === 1 && batch.operations[0]
        const original = !this.#prefix && !this.#editor.remainder && this.#editor.original
        const isolated = original && op && op.type === "table.columns" && op.appendFields
            ? isolateAppendTarget(original, op.componentId) : undefined
        const context = { editor: this.#editor, scope: this.#scope, request: this.#request, evidence: this.evidence, plan: this.#plan }
        const checked = validateCandidate(context, proposal, false, isolated)
        if (Array.isArray(checked)) return this.retry(proposal, checked, visible, context)
        return this.accept(proposal, checked, isolated, batch?.operations)
    }

    private accept(proposal: Proposal, checked: CandidateBlock, isolated: WorkspaceDocument | undefined,
        operations?: WorkspaceOperation[]): WorkspaceDraftIssue[] {
        if (this.#presentationRetry) {
            const { baseline, issues } = this.#presentationRetry
            const masked = presentationProbe({ ...proposal, candidate: { ...checked.document } }, issues)
            // The provider can drop a free-text description instead of replaying rejected input.
            if (masked && !checked.document.description && !issues.some(issue => issue.path[0] === "description")) {
                masked.candidate.description = baseline.description
            }
            if (!masked || !isDeepStrictEqual(masked.candidate, baseline)) return invalidTarget()
        }
        const before = this.#editor.original
        const baseline = isolated ?? this.#prefix?.base ?? before
        if (this.#prefix?.concrete.actions.length &&
            compilePresentation(checked.document, this.#prefix.concrete)?.kind !== "text") {
            return [{ code: "invalid_document", path: ["editPlan"], repairable: true, message: "候选操作覆盖了其他已指定的调整。" }]
        }
        if (before && checked.mode === "edit") {
            try {
                assertOrdinaryTransformWrite(this.#editor.remainder ?? before, checked.document, true)
            } catch {
                return invalidTarget()
            }
            const changes = displayChanges(this.#editor.remainder ?? before, checked.document)
            if (changes?.columns.some(({ componentId }) =>
                checked.document.components.some((c) => c.id === componentId) ||
                !this.#plan?.actions.some((a) => a.kind === "remove" && a.targetId === componentId))) {
                return invalidTarget()
            }
        }
        if (this.#expected) {
            if (checked.mode !== "edit" || !isDeepStrictEqual(this.#expected, checked.document)) return invalidTarget()
        } else if (this.#plan && baseline && checked.mode === "edit" && !matchesPlan(baseline, checked.document, this.#plan, operations)) {
            return [{ code: "invalid_document", path: ["editPlan"], repairable: true, message: "实际变化与本轮意图不符。" }]
        }
        this.accepted = checked
        return []
    }

    private retry(proposal: Proposal, checked: WorkspaceDraftIssue[], visible: WorkspaceDocument | null | undefined,
        context: Parameters<typeof validateCandidate>[0]): WorkspaceDraftIssue[] {
        // Retry a malformed aggregate projection once. Never let a correction
        // switch datasets, remove a condition or mutate an existing component.
        if (proposal.mode === "operations" && !this.#retryScope && checked.length === 1 &&
            checked[0]?.code === "invalid_binding" && isDeepStrictEqual(checked[0].path, ["queries"])) {
            this.#retryScope = additionScope(proposal.candidate, visible)
            if (this.#retryScope) return [{ ...checked[0], path: ["queries", "aggregates"], repairable: true }]
        }
        if (proposal.mode === "operations" && !this.#retryScope && checked[0]?.code === "invalid_document" &&
            (this.#editor.remainder || proposal.candidate.placement)) {
            const scope = additionScope(proposal.candidate, visible)
            const complete = scope && missingDisplayProbe(proposal.candidate)
            if (complete) {
                const preflight = validateCandidate(context, { ...proposal, candidate: complete }, true)
                if (Array.isArray(preflight)) {
                    const question = preflight.find((issue) => issue.code === "unconfirmed_query_value")
                    return question ? [question] : checked
                }
                this.#retryScope = scope
                return [{ ...checked[0], path: ["components", "queryId"], repairable: true }]
            }
        }
        const probe = presentationProbe(proposal, checked)
        if (!probe || this.#presentationRetry) return checked
        const validated = validateCandidate(context, probe, true)
        if (Array.isArray(validated)) return checked
        this.#presentationRetry = { baseline: validated.document, issues: checked }
        return checked.map((issue) => ({ ...issue, repairable: true }))
    }
}
