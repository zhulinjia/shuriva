import { unchanged, type Unchanged } from "../workspaces/editing/unchanged.js"
import { aiFailure } from "./failure.js"
import { bindReadInputs } from "./proposal-queries.js"
import { bindingIssues } from "./binding-feedback.js"
import { planSubview, planTableColumns, scopedAction, type NameColumns } from "./subview-plan.js"
import { checkDetailBinding, checkScatterBindings } from "../workspaces/editing/edit-preflight.js"
import { replayOperationsSchema, workspaceOperationsSchema, type WorkspaceOperation } from "../workspaces/editing/schemas/operations.js"
import { restoreViewRanges } from "./time-projection.js"
import { retainRecordTitles } from "./table-presentation.js"
import { compileRowDetail } from "../workspaces/editing/presentation-plan.js"
import { prepareLabelGroups } from "./statistic-labels.js"
import { assertOrdinaryTransformWrite } from "../workspaces/transform-policy.js"
import { componentIdConflicts, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { getWorkspaceComponentBinding, validateWorkspaceComponentBinding } from "../workspaces/runtime-validation.js"
import { BindingEvidence, rootBindings } from "./binding-evidence.js"
import type { DraftRequest } from "./draft-validation.js"
import type { GenerationScope } from "./generation-sources.js"
import type { Proposal } from "./schemas/workspace-tool-input.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { isDeepStrictEqual } from "node:util"
import { reviewWorkspaceEdit } from "../workspaces/editing/workspace-edit.js"
import { validViewInheritance } from "./edit-result.js"
import { compileViewPlan } from "../workspaces/editing/view-plan.js"
import type { ConcreteEdits } from "../workspaces/editing/schemas/edit-commands.js"
import { invalidTarget } from "./candidate-bindings.js"
import { mergeSubviewScope, validateEditor, type Editor } from "./candidate-editor.js"
import { hiddenLayoutIssues, validateCandidate, type CandidateBlock } from "./candidate-validation.js"
import { compileReadInput } from "./proposal-queries.js"
import { prepareCandidateReads } from "./prepare-reads.js"
import { restoreTarget, targetQuestion } from "./targeted-edit.js"
import { bindControls, chartCopyInputs } from "./control-plan.js"
import { draftIssue, type Feedback } from "./validation-feedback.js"
import { queryPaths } from "./candidate-paths.js"
import { attachPointDetails, separatePointDetails } from "./candidate-point-detail.js"
import { duplicateComponent, descendants } from "../../shared/duplicate-component.js"
import { ownedBlocks } from "../../shared/workspace-subviews.js"
import { isRecordTable } from "../../shared/record-layout.js"


/** Keep the candidate private. The model can only cite the result of a successful validation. */
export class Candidates {
    readonly #editor: Editor
    readonly #scope: GenerationScope
    readonly #request: DraftRequest
    readonly evidence = new BindingEvidence()
    get boundEdits() {
        return this.#boundEdits
    }
    #boundEdits?: ConcreteEdits
    accepted?: CandidateBlock
    #paths = new Map<string, (string | number)[]>()
    // Only retain generated identities for deterministic replay within this turn.
    // Bindings, permissions and reads are rebuilt on every candidate.
    readonly #detailIds = new Map<string, { id: string; queryId: string }>()
    #pending?: CandidateBlock
    filterQuestion?: string

    constructor(editor: Editor, scope: GenerationScope, request: DraftRequest) {
        this.#editor = editor
        this.#scope = scope
        this.#request = request
    }

    reviewBaseline() {
        return this.#editor.original
    }

    get restrictedLayout() {
        return !!this.#editor.remainder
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
            if (definitions.some(item => item && typeof item === "object" &&
                "id" in item && item.id === query.id && "datasourceId" in item && item.datasourceId === query.datasourceId &&
                "sql" in item && item.sql === query.sql)) {
                this.evidence.recordDefinition(query, this.#scope.bindings)
            }
        }
    }

    restart() {
        if (this.accepted) throw aiFailure("ai_invalid_reference")
        this.#boundEdits = undefined
        this.#pending = undefined
    }

    async editScopedBlock(plan: ConcreteEdits, nameColumns: NameColumns, signal: AbortSignal): Promise<AssistantBlock | Unchanged> {
        const { original, remainder, count } = this.#editor
        const action = scopedAction(plan.actions)
        const clarify = { kind: "question" as const, text: "请单独指定要查看明细的图表、指标卡或计数卡，保留其他组件。", options: [] }
        if (this.accepted || count || !original) return clarify
        if (!action) return plan.actions.length === 1 ? clarify :
            { ...clarify, text: "这些设置的目标不同或互相冲突，请确认要调整的表格和设置。未保存任何修改。" }
        const full = this.#editor.projection?.full ?? remainder ?? original
        const table = action?.kind === "tableColumns" ? await planTableColumns(original, action, nameColumns, full) : undefined
        if (table?.componentId) {
            const { componentId, columns } = table
            if (table.unchanged) return unchanged()
            const issues = this.propose({ mode: "operations", presentation: "live",
                candidate: { operations: [{ type: "component.update", componentId, changes: { columns } }] } })
            const issue = this.#pending ? (await this.prepare(signal))[0] : issues[0]
            if (issue?.path[0] === "operations" && issue.path[1] === "unchanged") {
                return unchanged()
            }
            return this.accepted ?? { ...clarify, text: issue?.diagnostic?.reason ?? "列设置与当前表格不匹配，请核对目标列和格式。" }
        }
        const result = action?.kind === "subview" ? await planSubview(original, action, this.#scope, nameColumns, full) : table?.document
        if (!result) return { ...clarify, text: "请指定一张已有表格和它的输出列。未修改其他组件。" }
        if ("kind" in result) return result
        if (isDeepStrictEqual(result, original) && action?.kind === "tableColumns") return unchanged(action.targetId)
        if (validateEditor({ ...this.#editor, original: result }, this.#scope).length) {
            return { ...clarify, text: "无法按当前查询和权限还原明细范围。请检查分组、筛选条件和明细字段权限。" }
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

    async copyRecords(plan: ConcreteEdits, signal: AbortSignal): Promise<AssistantBlock | { issues: Feedback[] } | undefined> {
        const { original, projection, remainder } = this.#editor
        const action = plan.actions.find(a => a.kind === "copy" && original?.components.some(c => c.id === a.targetId && (c.type === "table" || c.type === "chart" && ownedBlocks(original, c.id).length)))
        if (!original || action?.kind !== "copy") return
        if (plan.actions.length !== 1) return { issues: [{ code: "edit_constraint", path: ["actions"],
            reason: "记录组件的 copy 须独立提交，副本 ID 由系统生成。请按原要求自主安排可独立交付的部分，保留其余需求。若须全部同时完成，请评估其他方案或解释限制。" }] }
        const document = structuredClone(original)
        const table = document.components.find(c => c.id === action.targetId)
        const query = table && (table.type === "table" || table.type === "chart") && document.queries.find(q => q.id === table.queryId)
        if (this.accepted || projection || remainder || !table ||
            !query || table.type !== "chart" && (table.type !== "table" || !isRecordTable(table, query)) || table.layout?.hidden) {
            return { kind: "question", text: "请在完整工作台中单独选择一张可见的普通记录表、卡片、列表或带明细的图表进行复制。", options: [] }
        }
        const branch = descendants(document, new Set([table.id]))
        if (document.components.some(c => branch.has(c.id) && "transforms" in c && c.transforms?.length))
            return { issues: [{ code: "edit_constraint", path: ["actions", 0, "targetId"],
                reason: "展示脚本的授权只适用于原组件。可单独创建一个组件，为新目标生成脚本，不能复制已有脚本的授权。" }] }
        const { copies, targetId } = duplicateComponent(document, table)
        // An AI copy must not create additional write entry points.
        for (const copy of copies) if (copy.type === "table") delete copy.form
        const [hidden] = hiddenLayoutIssues(document, original)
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

    toggleRowEdit(plan: ConcreteEdits): AssistantBlock | Unchanged {
        const { projection } = this.#editor
        const [action] = plan.actions
        if (this.accepted || !projection || plan.actions.length !== 1 || action?.kind !== "rowEdit" ||
            action.targetId !== projection.component.id || projection.context.rowEdit === undefined) return targetQuestion()
        if (projection.context.rowEdit === action.enabled) {
            return unchanged()
        }
        const draft: CandidateBlock = { kind: "draft", mode: "edit", presentation: "live", document: projection.document }
        const result = restoreTarget(projection, draft, plan)
        if (result.kind !== "draft") return result
        validateWorkspaceComponentBinding(getWorkspaceComponentBinding(result.document, action.targetId), this.#scope.bindings)
        this.#boundEdits = plan
        this.accepted = draft
        return draft
    }

    // Remove a single reference locally. Never let the model resubmit the table, its query or other actions.
    removeAction(plan: ConcreteEdits): AssistantBlock {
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

    compileEdits(plan: ConcreteEdits) {
        const { protectedDraft, remainder, count, original } = this.#editor
        if (remainder || count || !original || !protectedDraft.current) return
        const scatter = checkScatterBindings(original, plan, this.#scope.bindings)
        if (scatter) return scatter
        const labels = plan.actions.find((action) => action.kind === "labelFields")
        if (labels) {
            if (plan.actions.length !== 1) {
                return { kind: "question" as const, text: "这次是否只修改统计字段的显示名，保留其他内容？", options: [] }
            }
            return prepareLabelGroups(protectedDraft.current, labels, this.#editor.projection?.full ?? remainder ?? original)
        }
        const row = plan.actions.find(action => action.kind === "addRowDetail")
        if (!row) {
            const view = compileViewPlan(protectedDraft.current, plan)
            return view?.kind === "call" ? chartCopyInputs(view) : view
        }
        const detail = compileRowDetail(protectedDraft.current, plan, this.#scope.bindings)
        if (detail?.kind !== "call") return detail
        const edit = reviewWorkspaceEdit(original, detail.args.candidate)
        if ("issue" in edit) return { kind: "question" as const, text: edit.issue.reason, options: [] }
        return checkDetailBinding(edit.document, row.targetId, this.#scope.bindings) ?? detail
    }

    propose(input: Proposal, staged = false): readonly WorkspaceDraftIssue[] {
        if (this.accepted) return invalidTarget()
        this.#pending = undefined
        const evaluated = this.evaluate(input, staged)
        if (!("checked" in evaluated)) return evaluated
        const { checked, operations } = evaluated
        this.#paths = queryPaths(operations ?? [], this.#editor.remainder ?? this.#editor.original, checked.document)
        evaluated.detailPaths?.forEach((path, id) => this.#paths.set(id, [...path]))
        this.#pending = checked
        return []
    }

    // Inspect the same bindings as a submission without accepting, preparing or
    // retaining a candidate. A later proposal always starts from its own input.
    checkConsistency(input: Proposal): readonly WorkspaceDraftIssue[] {
        const evaluated = this.evaluate(input, false, true)
        return "checked" in evaluated ? [] : evaluated
    }

    private evaluate(input: Proposal, staged: boolean, inspecting = false): readonly WorkspaceDraftIssue[] |
        { checked: CandidateBlock; operations?: WorkspaceOperation[]; detailPaths?: Map<string, WorkspaceDraftIssue["path"]> } {
        if (input.independent && input.mode !== "create") return [draftIssue("invalid_document", ["independent"],
            "独立结果只能用 create 模式，不能同时修改当前工作台。")]
        if (this.accepted) return invalidTarget()
        const current = this.#editor.protectedDraft.current ?? undefined
        // Public references never resolve private drill-down queries. Keep the
        // original editor only for restoring and checking protected settings.
        const prior = current && input.mode !== "create" ? { ...current, ...rootBindings(current) } : undefined
        const known = this.evidence.project(this.#scope.bindings, prior)
        const separated = separatePointDetails(input, this.#editor.projection || this.#editor.remainder ? undefined : prior)
        if (separated.issues.length) return separated.issues
        const reads = bindReadInputs(separated.proposal, known, prior)
        if (reads.issues.length) {
            const components = input.candidate.components
            if (input.mode === "operations" || !Array.isArray(components) || reads.issues.some(i =>
                i.diagnostic?.code === "scope_restricted" || i.diagnostic?.code === "source" ||
                i.diagnostic?.code === "unavailable_dependency" || i.diagnostic?.code === "sql_contract")) return reads.issues
            const conflicts = componentIdConflicts(components).map(({ path, reason, layout }): WorkspaceDraftIssue => ({
                code: "invalid_document", path, message: reason,
                diagnostic: { code: "custom", reason, stage: "contract", constraint: { layout } },
            }))
            return [reads.issues[0]!, ...conflicts, ...reads.issues.slice(1)]
        }
        const bound = bindControls(reads.proposal, prior, () => this.#scope.bindings)
        if (bound.issues) return bindingIssues(input, reads.proposal, bound.issues, known, current)
        let proposal = current ? retainRecordTitles(bound.proposal, current) : bound.proposal
        const visible = this.#editor.remainder ? undefined : this.#editor.protectedDraft.current
        if (visible && separated.origin && proposal.mode === "operations") {
            proposal = { ...proposal, candidate: restoreViewRanges(visible, proposal.candidate, separated.origin) }
        }
        const schema = staged ? replayOperationsSchema : workspaceOperationsSchema
        const batch = proposal.mode === "operations" ? schema.safeParse(proposal.candidate).data : undefined
        const projection = this.#editor.projection
        if (projection && batch?.operations.some(op => "componentId" in op && op.componentId !== projection.component.id ||
            "nodeId" in op && (op.type !== "layout.patch" || op.nodeId !== projection.component.id ||
                Object.keys(op.changes).some(key => !["weight", "basis", "height"].includes(key))) ||
            op.type === "component.update" && ("form" in op.changes || "pageFilters" in op.changes))) {
            const question = targetQuestion()
            if (question.kind === "question") {
                const protectedOperation = batch.operations.some(op => op.type === "component.update" && ("form" in op.changes || "pageFilters" in op.changes))
                return [{ code: "invalid_binding", path: protectedOperation ? ["target"] : ["target", "componentId"],
                    targetBlocked: true, message: question.text }]
            }
        }
        const context = { editor: this.#editor, scope: this.#scope, request: this.#request, evidence: this.evidence, plan: separated.origin, staged }
        const checked = validateCandidate(context, proposal, input, batch?.operations)
        if (Array.isArray(checked)) return bindingIssues(input, reads.proposal, checked, known, current)
        let detailPaths
        if (separated.details.length) {
            const previous = checked.mode === "edit" ? this.#editor.remainder ?? this.#editor.original : undefined
            const attached = attachPointDetails(checked.document, separated.details, this.#scope, known, inspecting ? new Map(this.#detailIds) : this.#detailIds, previous)
            if (attached.issues) return attached.issues
            checked.document = attached.document
            detailPaths = attached.paths
        }
        const operation = batch?.operations[0]
        if (operation?.type === "component.update" && operation.changes.recordEdit?.kind === "borrow") {
            checked.reuse = { ...operation.changes.recordEdit, targetId: operation.componentId }
        }
        const issues = this.checkChanges(checked, batch?.operations, separated.origin)
        return issues.length ? issues : { checked, operations: batch?.operations, detailPaths }
    }

    private checkChanges(checked: CandidateBlock,
        operations?: WorkspaceOperation[], origin?: ConcreteEdits): WorkspaceDraftIssue[] {
        const before = this.#editor.original

        if (before && checked.mode === "edit") {
            try {
                assertOrdinaryTransformWrite(this.#editor.remainder ?? before, checked.document, true)
            } catch {
                return invalidTarget()
            }
            if (origin && operations && !validViewInheritance(before, checked.document, origin, operations)) {
                return [draftIssue("invalid_binding", ["components"], "复用的私有设置必须保留原查询、字段和筛选绑定。请核对来源，或为新组件单独指定设置。")]
            }
        }
        // A selected component cannot replace a shared query, including via a full document.
        // Reject scope violations before preparing SQL.
        if (this.#editor.projection) {
            const result = restoreTarget(this.#editor.projection, checked, undefined, this.#scope.bindings)
            if (result.kind === "question") {
                return [{ code: "invalid_binding", path: ["target"], targetBlocked: true, message: result.text }]
            }
        }
        return []
    }

    // No proposal result, reference or summary can observe a partial preflight.
    async prepare(signal: AbortSignal): Promise<WorkspaceDraftIssue[]> {
        const pending = this.#pending
        this.#pending = undefined
        if (!pending) return invalidTarget()
        const result = await prepareCandidateReads(this.#scope, pending, this.#editor.remainder ?? this.#editor.original, signal, this.#paths)
        if (result) {
            return result.issues
        }
        this.accepted = pending
        return []
    }

}
