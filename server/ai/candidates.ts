import { aiFailure } from "./failure.js"
import { applyDisplayEdit, completeDisplayAction, displayFeedback, type PendingDisplay } from "./display-edit.js"
import type { DisplayReferences } from "./display-scope.js"
import { bindReadInputs } from "./proposal-queries.js"
import { matchesDisplayEdit } from "./display-result.js"
import { planSubview, planTableColumns, respectsOwnership, scopedAction, type NameColumns } from "./subview-plan.js"
import { checkDetailBinding, checkScatterBindings, planConflict, preflightEdit } from "../workspaces/editing/edit-preflight.js"
import { replayOperationsSchema, workspaceOperationsSchema, type StructureOperation, type WorkspaceOperation } from "../workspaces/editing/schemas/operations.js"
import { restoreViewRanges } from "./time-projection.js"
import { retainRecordTitles } from "./table-presentation.js"
import { compileComposition, compilePresentation, compileRowDetail } from "../workspaces/editing/presentation-plan.js"
import { prepareStatisticLabels } from "./statistic-labels.js"
import { assertOrdinaryTransformWrite } from "../workspaces/transform-policy.js"
import { displayChanges } from "../../shared/display-plan/document.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { ServiceError } from "../errors.js"
import { getWorkspaceComponentBinding, validateWorkspaceComponentBinding } from "../workspaces/runtime-validation.js"
import { BindingEvidence, rootBindings } from "./binding-evidence.js"
import type { DraftRequest } from "./draft-validation.js"
import type { GenerationScope } from "./generation-sources.js"
import type { FieldInspections } from "./field-inspections.js"
import type { DeliveryTarget } from "./schemas/delivery-target.js"
import type { Proposal } from "./schemas/workspace-tool-input.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { isDeepStrictEqual } from "node:util"
import { reviewWorkspaceEdit } from "../workspaces/editing/workspace-edit.js"
import { matchesPlan } from "./edit-result.js"
import { compileViewPlan } from "../workspaces/editing/view-plan.js"
import type { EditPlan } from "../workspaces/editing/schemas/edit-plan.js"
import { invalidTarget } from "./candidate-bindings.js"
import { mergeSubviewScope, validateEditor, type Editor } from "./candidate-editor.js"
import { hiddenLayoutIssue, validateCandidate, type CandidateBlock } from "./candidate-validation.js"
import { compileReadInput } from "./proposal-queries.js"
import { WorkspaceTask } from "./workspace-task.js"
import { prepareCandidateReads } from "./prepare-reads.js"
import { restoreTarget, targetQuestion } from "./targeted-edit.js"
import { bindControls } from "./control-plan.js"
import { draftIssue } from "./validation-feedback.js"
import { queryPaths } from "./candidate-paths.js"
import { duplicateComponent } from "../../shared/duplicate-component.js"
import { isRecordTable } from "../../shared/record-layout.js"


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
    accepted?: CandidateBlock
    #paths = new Map<string, (string | number)[]>()
    #pending?: CandidateBlock
    displayQuestion?: Pick<PendingDisplay, "partial">
    filterQuestion?: string

    constructor(editor: Editor, scope: GenerationScope, request: DraftRequest, onDescribe?: (ok: boolean) => void) {
        this.#editor = editor
        this.#scope = scope
        this.#request = request
        this.task = new WorkspaceTask(scope, this.evidence, editor.protectedDraft.current ?? undefined, onDescribe)
    }

    reviewBaseline() {
        return this.#editor.original
    }

    reportTargets(draft: CandidateBlock) {
        const { projection, remainder, original } = this.#editor
        const prior = new Set(remainder?.components.map(c => c.id))
        const visible = new Set(original && rootBindings(original).components.map(c => c.id))
        return new Set(rootBindings(draft.document).components.flatMap(c => {
            if (c.type === "placeholder") return []
            if (draft.mode === "edit" && (projection ? projection.component.id !== c.id : prior.has(c.id) && !visible.has(c.id))) return []
            return [c.id]
        }))
    }

    // Selected edits carry no form in the proposal. Use the protected binding
    // locally to check row-edit availability without widening the model's scope.
    recordForm(table: Extract<WorkspaceDocument["components"][number], { type: "table" }>, baseline = false) {
        const { projection } = this.#editor
        if (!projection) return { form: table.form, targeted: false }
        const { component } = projection
        const form = component.type === "table" && component.id === table.id ? component.form : undefined
        const action = baseline ? undefined : this.#plan?.actions[0]
        if (form && action?.kind === "rowEdit" && action.targetId === table.id) {
            return { form: { ...form, updateEntry: action.enabled ? "both" as const : "toolbar" as const }, targeted: true }
        }
        return { form, targeted: true }
    }

    // Only complete SELECT definitions from the server's authorized dialogue
    // projection count as evidence. Never infer a binding from text or fragments.
    recordHistory(items: unknown) {
        if (!Array.isArray(items)) return
        for (const item of items as unknown[]) {
            if (!item || typeof item !== "object" || !("query" in item) || !item.query || typeof item.query !== "object") continue
            const query = compileReadInput({ ...item.query, id: "history" }, this.#scope.bindings, [])
            if (!("diagnostic" in query)) this.evidence.recordDefinition(query, this.#scope.bindings)
        }
    }

    recordVisibleQueries(projection: unknown) {
        const current = this.#editor.protectedDraft.current
        if (!current || !projection || typeof projection !== "object") return
        const definitions: unknown[] = "queries" in projection && Array.isArray(projection.queries) ? projection.queries
            : "query" in projection ? [projection.query] : [projection]
        for (const query of rootBindings(current).queries) {
            if (query.sql && definitions.some(item => item && typeof item === "object" &&
                "id" in item && item.id === query.id && "datasourceId" in item && item.datasourceId === query.datasourceId &&
                "sql" in item && item.sql === query.sql)) {
                this.evidence.recordDefinition(query, this.#scope.bindings)
            }
        }
    }

    restart() {
        if (this.accepted) throw aiFailure("ai_invalid_reference")
        this.#expected = undefined
        this.#prefix = undefined
        this.#plan = undefined
        this.#pending = undefined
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

    async editScopedBlock(plan: EditPlan, nameColumns: NameColumns, signal: AbortSignal): Promise<AssistantBlock> {
        const { original, remainder, count } = this.#editor
        const action = scopedAction(plan.actions)
        const clarify = { kind: "question" as const, text: "请单独指定要查看明细的图表或指标卡，保留其他组件。", options: [] }
        if (this.accepted || count || !original) return clarify
        if (!action) return plan.actions.length === 1 ? clarify :
            { ...clarify, text: "这些设置的目标不同或互相冲突，请确认要调整的表格和设置。未保存任何修改。" }
        const full = this.#editor.projection?.full ?? remainder ?? original
        const table = action?.kind === "tableColumns" ? await planTableColumns(original, action, nameColumns, full) : undefined
        if (table?.componentId) {
            const { componentId, columns } = table
            if (table.unchanged) return { kind: "text", refs: [], text: "表格已按此配置，未重复保存。" }
            this.#plan = { actions: [{ kind: "update", targetId: componentId, aspect: "columns" }] }
            const issues = this.propose({ mode: "operations", presentation: "live",
                candidate: { operations: [{ type: "table.columns", componentId, columns }] } })
            const issue = this.#pending ? (await this.prepare(signal))[0] : issues[0]
            if (issue?.path[0] === "editPlan" && issue.path[1] === "unchanged") {
                return { kind: "text", refs: [], text: "表格已按此配置，未重复保存。" }
            }
            return this.accepted ?? { ...clarify, text: issue?.diagnostic?.reason ?? "列设置与当前表格不匹配，请核对目标列和格式。" }
        }
        const result = action?.kind === "subview" ? await planSubview(original, action, this.#scope, nameColumns, full) : table?.document
        if (!result) return { ...clarify, text: "请指定一张已有表格和它的输出列。未修改其他组件。" }
        if ("kind" in result) return result
        if (isDeepStrictEqual(result, original) && action?.kind === "tableColumns") return { kind: "text", refs: [], subviewOwnerId: action.targetId,
            text: "明细表已按此配置，未重复保存。" }
        if (validateEditor({ ...this.#editor, original: result }, this.#scope).length) {
            return { ...clarify, text: "该入口无法按当前权限读取分组明细。请确认分组字段允许筛选，并检查明细字段权限。" }
        }
        const document = remainder ? mergeSubviewScope(remainder, original, result) : result
        if (!document) return clarify
        // Private detail projections are built exclusively from verified identifiers.
        const draft: CandidateBlock = { kind: "draft", mode: "edit", presentation: "live", document }
        const failed = await prepareCandidateReads(this.#scope, draft, remainder ?? original, signal)
        if (failed) return { ...clarify, text: failed.issue.message }
        this.accepted = draft
        return draft
    }

    async copyRecords(plan: EditPlan, signal: AbortSignal): Promise<AssistantBlock | undefined> {
        const { original, projection, remainder } = this.#editor
        const action = plan.actions.find(a => a.kind === "copy" && original?.components.some(c => c.id === a.targetId && c.type === "table"))
        if (!original || action?.kind !== "copy") return
        const document = structuredClone(original)
        const table = document.components.find(c => c.id === action.targetId)
        const query = table?.type === "table" && document.queries.find(q => q.id === table.queryId)
        if (this.accepted || projection || remainder || plan.actions.length !== 1 || !table ||
            !query || !isRecordTable(table, query) || table.layout?.hidden) {
            return { kind: "question", text: "请在完整工作台中单独选择一张可见的普通记录表、卡片或列表进行复制。", options: [] }
        }
        const { copies, targetId } = duplicateComponent(document, table)
        // An AI copy must not create additional write entry points.
        for (const copy of copies) if (copy.type === "table") delete copy.form
        const hidden = hiddenLayoutIssue(document, original)
        if (hidden) return { kind: "question", text: hidden.message, options: [] }
        const parsed = workspaceDocumentSchema.safeParse(document)
        const previous = new Map(document.queries.map(query => [query.id, query]))
        if (!parsed.success || validateEditor({ ...this.#editor, original: parsed.data, previous }, this.#scope).length) {
            return { kind: "question", text: "无法独立复制此组件，请检查组件数量、查询及关联设置。", options: [] }
        }
        assertOrdinaryTransformWrite(original, parsed.data, true)
        const draft: CandidateBlock = { kind: "draft", mode: "edit", presentation: "live", document: parsed.data,
            reuse: { kind: "copy", sourceId: table.id, targetId } }
        const failed = await prepareCandidateReads(this.#scope, draft, original, signal)
        if (failed) return { kind: "question", text: failed.issue.message, options: [] }
        this.accepted = draft
        return draft
    }

    toggleRowEdit(plan: EditPlan): AssistantBlock {
        const { projection } = this.#editor
        const [action] = plan.actions
        if (this.accepted || !projection || plan.actions.length !== 1 || action?.kind !== "rowEdit" ||
            action.targetId !== projection.component.id || projection.context.rowEdit === undefined) return targetQuestion()
        if (projection.context.rowEdit === action.enabled) {
            return { kind: "text", refs: [], text: "行编辑入口已按此配置，未重复保存。" }
        }
        const draft: CandidateBlock = { kind: "draft", mode: "edit", presentation: "live", document: projection.document }
        const result = restoreTarget(projection, draft, plan)
        if (result.kind !== "draft") return result
        validateWorkspaceComponentBinding(getWorkspaceComponentBinding(result.document, action.targetId), this.#scope.bindings)
        this.#plan = plan
        this.accepted = draft
        return draft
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
            return prepareStatisticLabels(protectedDraft.current, labels, this.#editor.projection?.full ?? remainder ?? original)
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
            const edit = presentation.kind === "call" ? reviewWorkspaceEdit(original, presentation.args.candidate)
                : presentation.operations.length ? reviewWorkspaceEdit(original, { operations: presentation.operations }) : { document: original }
            if ("issue" in edit) return { kind: "question" as const, text: edit.issue.reason, options: [] }
            if (!partial && "unchanged" in edit && edit.unchanged) return { kind: "text" as const, refs: [], text: "本次设置与当前配置相同，未重复保存。" }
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

    propose(input: Proposal, inspections?: FieldInspections, staged = false): readonly WorkspaceDraftIssue[] {
        if (input.independent && input.mode !== "create") return [draftIssue("invalid_document", ["independent"],
            "独立结果只能用 create 模式，不能同时修改当前工作台。")]
        if (this.accepted) return invalidTarget()
        const current = this.#editor.protectedDraft.current ?? undefined
        this.#pending = undefined
        const known = this.evidence.project(this.#scope.bindings, input.mode === "create" ? undefined : current)
        const reads = bindReadInputs(input, known, current)
        if (reads.issues.length) return reads.issues
        const bound = bindControls(reads.proposal, current, () => this.#scope.bindings)
        if (bound.issues) return bound.issues
        let proposal = current ? retainRecordTitles(bound.proposal, current) : bound.proposal
        const visible = this.#editor.remainder ? undefined : this.#editor.protectedDraft.current
        if (visible && this.#plan && proposal.mode === "operations") {
            proposal = { ...proposal, candidate: restoreViewRanges(visible, proposal.candidate, this.#plan) }
        }
        const schema = staged ? replayOperationsSchema : workspaceOperationsSchema
        const batch = proposal.mode === "operations" ? schema.safeParse(proposal.candidate).data : undefined
        if (batch && current && inspections) {
            const mapped = inspections.bindEdits(current, batch.operations)
            if (mapped === "mismatch") return [draftIssue("invalid_binding", ["operations"],
                "字典映射的查询来源或字段已变化，请保留原组件、原输出列和授权来源。")]
            if (mapped === "bound") proposal = { ...proposal, candidate: batch }
        }
        const projection = this.#editor.projection
        if (projection && batch?.operations.some(op => "componentId" in op && op.componentId !== projection.component.id ||
            op.type === "component.update" && Object.hasOwn(op.changes, "form"))) {
            const question = targetQuestion()
            if (question.kind === "question") {
                return [{ code: "invalid_binding", path: ["target"], targetBlocked: true, message: question.text }]
            }
        }
        let submittedPositions: Map<number, number> | undefined
        if (this.#prefix) {
            if (!batch || batch.placement) return [draftIssue("invalid_document", ["editPlan"], "请只提交剩余的组件设置操作。")]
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
            submittedPositions = new Map(pending.map((op, i) => [operations.length + i, batch.operations.indexOf(op)]))
            proposal = { ...proposal, candidate: { operations: [...operations, ...pending] } }
        }
        const context = { editor: this.#editor, scope: this.#scope, request: this.#request, evidence: this.evidence, plan: this.#plan, submittedPositions, staged }
        const checked = validateCandidate(context, proposal, input, batch?.operations)
        if (Array.isArray(checked)) return checked
        const operation = batch?.operations[0]
        if (operation?.type === "component.update" && operation.changes.recordEdit?.kind === "borrow") {
            checked.reuse = { ...operation.changes.recordEdit, targetId: operation.componentId }
        }
        return this.accept(checked, batch?.operations)
    }

    private accept(checked: CandidateBlock,
        operations?: WorkspaceOperation[]): WorkspaceDraftIssue[] {
        const before = this.#editor.original
        const baseline = this.#prefix?.base ?? before
        if (this.#prefix?.concrete.actions.length &&
            compilePresentation(checked.document, this.#prefix.concrete)?.kind !== "text") {
            return [draftIssue("invalid_document", ["editPlan"], "候选操作覆盖了其他已指定的调整。")]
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
            return [draftIssue("invalid_document", ["editPlan"], "实际变化与提交的编辑计划不符。请核实目标和操作范围。")]
        }
        this.#paths = queryPaths(operations ?? [], this.#editor.remainder ?? before, checked.document)
        this.#pending = checked
        return []
    }

    // No proposal result, reference or summary can observe a partial preflight.
    async prepare(signal: AbortSignal, inspections?: FieldInspections, targets?: readonly DeliveryTarget[]): Promise<WorkspaceDraftIssue[]> {
        const pending = this.#pending
        this.#pending = undefined
        if (!pending) return invalidTarget()
        if (pending.mode === "create" && inspections?.creation) {
            const document = await inspections.bind(pending.document, signal, targets)
            if (!document) return [draftIssue("invalid_document", ["components"], "取值字典与展示列配置冲突，请核对目标列和格式。")]
            pending.document = document
        }
        // A selected component cannot replace a shared query, including via a full document.
        // Reject scope violations before preparing SQL.
        if (this.#editor.projection) {
            const result = restoreTarget(this.#editor.projection, pending)
            if (result.kind === "question") {
                return [{ code: "invalid_binding", path: ["target"], targetBlocked: true, message: result.text }]
            }
        }
        const result = await prepareCandidateReads(this.#scope, pending, this.#editor.remainder ?? this.#editor.original, signal, this.#paths)
        if (result) {
            return result.issues
        }
        this.accepted = pending
        return []
    }

}
