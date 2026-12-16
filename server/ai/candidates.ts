import { applyDisplayEdit, completeDisplayAction, literalDisplayAnswer, normalizeDisplayAction, type PendingDisplay } from "./display-edit.js"
import type { DisplayReferences } from "./display-scope.js"
import { confirmsStyle } from "./display-evidence.js"
import { matchesDisplayEdit } from "./display-result.js"
import { planSubview, respectsOwnership } from "./subview-plan.js"
import { preflightEdit } from "./edit-preflight.js"
import { isolateAppendTarget } from "../workspaces/editing/operations.js"
import { updateProperties } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { sameComponentUpdate } from "../workspaces/editing/structure.js"
import { workspaceOperationsSchema, type StructureOperation } from "../workspaces/editing/schemas/operations.js"
import type { RecordView } from "../../shared/schemas/workspace-blocks/record-view.js"
import { compileComposition, compilePresentation, compileRowDetail } from "./presentation-plan.js"
import { prepareStatisticLabels } from "./statistic-labels.js"
import { changedActionBindings, triggerQuery } from "../actions/bindings.js"
import { mergeInsertion } from "../workspaces/editing/insertion.js"
import { retainPrivateColumns } from "./table-presentation.js"
import { publicAnalysis, publicAppearance, publicChartTime, retainChartConfig, unconfirmedChartValues } from "./chart-config.js"
import { resolveRowsRelation } from "../datasources/related-rows.js"
import type { ActionReference } from "../../shared/schemas/action-binding.js"
import { assertOrdinaryTransformWrite } from "../workspaces/transform-policy.js"
import { displayChanges } from "../../shared/display-plan/document.js"
import { workspaceDocumentSchema, workspaceProposalSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { AssistantBlock, AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { ServiceError } from "../errors.js"
import {
    getWorkspaceComponentBinding,
    validateWorkspaceBindings,
    validateWorkspaceComponentBinding,
} from "../workspaces/runtime-validation.js"
import { changedBindingQueries } from "../workspaces/bindings.js"
import { BindingEvidence } from "./binding-evidence.js"
import { checkDraft, unconfirmedQueryValue, type DraftRequest } from "./draft-validation.js"
import type { GenerationScope, GenerationTarget } from "./generation-sources.js"
import type { Proposal } from "./schemas/workspace-tool-input.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { datasetPageSize } from "./tools/describe-dataset.js"
import { applyCountEdit, prepareCountEdit } from "./workspace-count-edit.js"
import { isDeepStrictEqual } from "node:util"
import { additionScope, matchesAddition, missingDisplayProbe, prepareWorkspaceEdit } from "./workspace-edit.js"
import { matchesPlan, redundantViews } from "./edit-result.js"
import { compileViewPlan } from "./view-plan.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import { redactFilters } from "./workspace-filter-values.js"

export type CandidateBlock = Extract<AssistantBlock, { kind: "draft" }>

export function publicRecordView(view: RecordView) {
    return view.kind === "alert" ? { kind: view.kind, valueField: view.valueField, operator: view.operator } : view
}

/** Expose references, never the server's mapping snapshot. */
export function describeForModel(document: WorkspaceDocument) {
    const { version, title, description, queries, components } = document
    if (version === 1) return { version, title, description, queries, components }
    const actions = document.actions?.map(({ id, operation, version, trigger }) => ({ id, operation, version, trigger }))
    return { version, title, description, queries, ...(actions && { actions }), components: components.map((component) => {
        if (component.type === "chart") {
            const { transforms: _private, time, appearance, analysis, ...visible } = component
            const style = publicAppearance(appearance)
            const stats = publicAnalysis(analysis)
            return { ...visible, ...(time && { time: publicChartTime(time) }), ...(style && { appearance: style }),
                ...(stats && { analysis: stats }) }
        }
        if (component.type !== "table") {
            const visible = { ...component }
            if ("transforms" in visible) delete visible.transforms
            if ("kpi" in visible && visible.kpi) {
                if (visible.kpi.openPanel) visible.kpi = { openPanel: visible.kpi.openPanel }
                else delete visible.kpi
            }
            return visible
        }
        const { columns, views: _views, rowsFrom, transforms: _transforms, recordView, ...base } = component
        const allowed = new Set(["field", "label", "format", "precision", "currency", "scale", "timeZone",
            "width", "order", "pin", "hidden", "wrap", "align", "group"])
        const projected = columns?.map((column) => Object.fromEntries(Object.entries(column).filter(([key]) => allowed.has(key))))
            .filter((item) => Object.keys(item).length > 1)
        return {
            ...base,
            ...(recordView && { recordView: publicRecordView(recordView) }),
            ...(projected?.length && { columns: projected }),
            ...(rowsFrom && { rowsFrom: { componentId: rowsFrom.componentId, relationId: rowsFrom.relationId } }),
        }
    }) }
}

export function prepareEditor(editor: AssistantTurn["editor"], selection?: GenerationTarget) {
    const full = editor?.document
    let original = full
    if (full && selection && !editor?.targetComponentId) {
        const queries = full.queries.filter((query) => query.datasourceId === selection.sourceId && query.table === selection.tableName)
        const ids = new Set(queries.map(({ id }) => id))
        // The selected table cannot authorize either side of an otherwise hidden dependency.
        if (full.version === 2) {
            const selected = new Set(full.components.flatMap((item) =>
                item.type !== "placeholder" && ids.has(item.queryId) ? [item.id] : []))
            for (const item of full.components) {
                if ((item.type !== "count" && item.type !== "metric") || !item.kpi?.openPanel || !selected.has(item.id)) continue
                if (!full.components.some(other => other.type !== "placeholder" && selected.has(other.id) &&
                    other.panel?.id === item.kpi?.openPanel)) {
                    throw new ServiceError("invalid_input", "明细面板涉及其他表，请取消单表限制后重试。", "ai_binding_unavailable")
                }
            }
            if (full.actions?.some((action) => selected.has(action.trigger.componentId))) {
                throw new ServiceError("invalid_input", "修改已绑定操作的表格时，请取消单表限制。", "ai_binding_unavailable")
            }
            if (full.components.some((item) => item.type === "table" && item.rowsFrom &&
                selected.has(item.id) !== selected.has(item.rowsFrom.componentId))) {
                throw new ServiceError("invalid_input", "关联列表需要同时核实父表和子表。请取消单表限制后重试。", "ai_binding_unavailable")
            }
        }
        const components = full.components.filter((component) => component.type !== "placeholder" && ids.has(component.queryId))
        if (queries.length !== full.queries.length || components.length !== full.components.length) {
            original = queries.length ? workspaceDocumentSchema.parse({
                version: full.version, title: full.title, queries, components,
            }) : undefined
        }
    }
    const protectedDraft = redactFilters(original)
    const count = editor?.targetComponentId ? prepareCountEdit(protectedDraft.current, editor.targetComponentId) : undefined
    const previous = new Map(original?.queries.map((query) => [query.id, query]))
    return { protectedDraft, count, previous, original, remainder: full !== original ? full : undefined }
}

function mergeSubviewScope(full: WorkspaceDocument, before: WorkspaceDocument, after: WorkspaceDocument) {
    if (full.version !== 2 || before.version !== 2 || after.version !== 2) return
    function merge<T extends { id: string }>(all: T[], initial: T[], updated: T[]) {
        const ids = new Set(initial.map(c => c.id))
        return [...all.flatMap(c => !ids.has(c.id) ? [c] : updated.filter(v => v.id === c.id)), ...updated.filter(c => !ids.has(c.id))]
    }
    return workspaceDocumentSchema.safeParse({ ...full, queries: merge(full.queries, before.queries, after.queries),
        components: merge(full.components, before.components, after.components) }).data
}

function restoreUntouched(full: WorkspaceDocument, edited: WorkspaceDocument) {
    // A restricted edit is a server-applied operation, so it cannot add or remove IDs.
    return workspaceDocumentSchema.parse({
        ...full,
        title: edited.title,
        queries: full.queries.map((item) => edited.queries.find(({ id }) => id === item.id) ?? item),
        components: full.components.map((item) => edited.components.find(({ id }) => id === item.id) ?? item),
    })
}

type Editor = ReturnType<typeof prepareEditor>

export function validateEditor(editor: Editor, scope: GenerationScope) {
    const { original: current, count, previous } = editor
    if (!current) return []
    try {
        // Binding validation uses the original operands, never the masked tokens.
        if (count) validateWorkspaceComponentBinding(getWorkspaceComponentBinding(current, count.component.id), scope.bindings)
        else {
            const changed = new Set<string>()
            if (current.version === 2) {
                // Validate a disposable copy only. Never refresh an old binding in the editor or on read.
                for (const action of current.actions ?? []) {
                    const next = resolveAction(scope, current, action)
                    if (!next) throw new Error("Unavailable action binding")
                    // A renewed grant can be proposed only with fresh evidence. Keep the original fingerprint
                    // until a replacement is explicitly reviewed and saved.
                    if (next.bindingFingerprint !== action.bindingFingerprint) changed.add(action.trigger.componentId)
                }
                const probe = structuredClone(current)
                for (const component of probe.components) {
                    if (component.type !== "table" || !component.rowsFrom) continue
                    const query = previous.get(component.queryId)!
                    const old = component.rowsFrom
                    const next = resolveMapping(scope, query.datasourceId, query.table, old.relationId)
                    const table = scope.bindings.get(query.datasourceId)?.tables.find((item) => item.name === query.table)
                    if (!next || !table?.columns.some(({ name }) => name === old.childField) || next.keyField !== old.keyField) {
                        throw new Error("Unavailable binding")
                    }
                    if (next.mappingFingerprint !== old.mappingFingerprint) {
                        changed.add(component.id)
                        component.rowsFrom = { ...old, ...next }
                    }
                }
                validateWorkspaceBindings(probe, scope.bindings, previous)
            } else validateWorkspaceBindings(current, scope.bindings, previous)
            return [...changed]
        }
        return []
    } catch {
        throw new ServiceError("invalid_input", "当前工作台包含不可用的数据绑定，请确认数据源和 AI 可见范围。", "ai_binding_unavailable")
    }
}

function invalidTarget(): WorkspaceDraftIssue[] {
    return [{ code: "invalid_document", path: ["operations"], message: "候选操作超出本轮编辑范围。" }]
}

/** Check all other constraints on a disposable copy. Never return it to the caller or model. */
function presentationProbe({ mode, candidate, presentation }: Proposal, issues: readonly WorkspaceDraftIssue[]): Proposal | undefined {
    if (mode !== "create" && mode !== "replace") return
    const copy = structuredClone(candidate)
    for (const { code, path } of issues) {
        if (code !== "invalid_document") return
        if (path.length === 1 && path[0] === "version" && mode === "create" && copy.version === undefined) {
            copy.version = 2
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

function resolveMapping(scope: GenerationScope, sourceId: string, table: string, relationId: string) {
    const source = scope.bindings.get(sourceId)
    if (!source || !scope.supports(sourceId, "data.relatedRows")) return
    const mapping = resolveRowsRelation(source.id, source.engine, source.primaryKeyTables, source.relations, relationId)
    if (!mapping || mapping.childTable !== table) return
    const { keyField, childField, keyType, mappingFingerprint } = mapping
    return { keyField, childField, keyType, mappingFingerprint }
}

/** Resolve visible mappings now. Action policies require restored filter values, which only checkDraft can provide. */
function prepareProposal(candidate: Proposal["candidate"], scope: GenerationScope): { document: unknown; actions?: ActionReference[] } | undefined {
    // The fast path below delegates validation to the persisted document schema.
    // No model proposal can supply server-owned display plans, even on ordinary tables.
    if (Array.isArray(candidate.components) && candidate.components.some((item) =>
        (item && typeof item === "object" && "transforms" in item) ||
        Array.isArray(item?.columns) && item.columns.some((column: unknown) =>
            column && typeof column === "object" && "displayPlan" in column))) return
    if (!("actions" in candidate) && (!Array.isArray(candidate.components) ||
        !candidate.components.some((item: unknown) => item && typeof item === "object" && "rowsFrom" in item))) return { document: candidate }
    const parsed = workspaceProposalSchema.safeParse(candidate)
    if (!parsed.success) return
    const { components, actions, ...document } = parsed.data
    const result = []
    for (const item of components) {
        if (item.type !== "table" || !item.rowsFrom) {
            result.push(item)
            continue
        }
        const query = document.queries.find(({ id }) => id === item.queryId)
        const mapping = query && resolveMapping(scope, query.datasourceId, query.table, item.rowsFrom.relationId)
        if (!mapping) return
        result.push({ ...item, rowsFrom: { ...item.rowsFrom, ...mapping } })
    }
    return { document: { ...document, components: result }, actions }
}

function bindActions(document: WorkspaceDocument, references: ActionReference[], scope: GenerationScope) {
    if (document.version !== 2) return
    try {
        const actions = references.map((ref) => scope.actionBinding(ref, triggerQuery(document, ref)))
        return workspaceDocumentSchema.parse({ ...document, actions })
    } catch {
        return
    }
}

/** A replacement may delete a child, but cannot disguise an unbound read as a rename. */
function losesParentConstraint(before: WorkspaceDocument, after: WorkspaceDocument) {
    if (before.version !== 2 || after.version !== 2) return false
    const removed = before.components.filter((item) => item.type === "table" && item.rowsFrom &&
        !after.components.some((next) => next.id === item.id && next.type === "table" && next.rowsFrom && next.queryId === item.queryId))
    if (!removed.length) return false
    const changed = changedBindingQueries(after, before)
    const linked = new Set(after.components.flatMap((item) => item.type === "table" && item.rowsFrom ? [item.queryId] : []))
    return removed.some((item) => {
        if (item.type !== "table") return false
        const previous = before.queries.find((query) => query.id === item.queryId)!
        return after.queries.some((query) => !linked.has(query.id) && (query.id === previous.id ||
            (changed.has(query.id) && query.datasourceId === previous.datasourceId && query.table === previous.table)))
    })
}

function resolveAction(scope: GenerationScope, document: Extract<WorkspaceDocument, { version: 2 }>,
    action: NonNullable<typeof document.actions>[number]) {
    try {
        const binding = scope.actionBinding(action, triggerQuery(document, action))
        if (!binding || binding.operation !== action.operation) return
        if ("keyField" in action && (!("keyField" in binding) || binding.keyField !== action.keyField)) return
        return binding
    } catch {
        return
    }
}

/** Keep the candidate private. The model can only cite the result of a successful validation. */
export class Candidates {
    readonly #editor: Editor
    readonly #scope: GenerationScope
    readonly #request: DraftRequest
    readonly evidence = new BindingEvidence()
    #expected?: WorkspaceDocument
    #prefix?: { operations: StructureOperation[]; base: WorkspaceDocument; concrete: EditPlan }

    get remainingPlan() {
        return this.#prefix ? this.#plan : undefined
    }
    #plan?: EditPlan
    #retryScope?: ReturnType<typeof additionScope>
    accepted?: CandidateBlock
    displayQuestion?: Pick<PendingDisplay, "partial">

    constructor(editor: Editor, scope: GenerationScope, request: DraftRequest) {
        this.#editor = editor
        this.#scope = scope
        this.#request = request
    }

    literalAnswer(pending?: PendingDisplay): EditPlan | undefined {
        const partial = pending?.partial
        const answer = partial && literalDisplayAnswer(partial, this.#request.instruction)
        if (answer) return { actions: [answer] }
    }

    // A generic question cannot carry verified slots. Ask the planner to
    // extract them once. This hint alone never chooses a field or grants an edit.
    needsDisplaySlots() {
        return /整格|占位|替换|显示(?:成|为)|显示规则|\b(?:replace|placeholder)\b/i.test(this.#request.instruction)
    }

    displayEdit(plan: EditPlan, refs: DisplayReferences, pending?: PendingDisplay): AssistantBlock {
        const { original, count, remainder } = this.#editor
        const input = plan.actions[0]
        this.displayQuestion = {}
        const clarify = (text: string) => ({ kind: "question" as const, text, options: [] })
        if (!original || original.version !== 2 || count || remainder || this.accepted ||
            plan.actions.length !== 1 || input?.kind !== "displayRule") {
            return clarify("这次涉及多项操作，尚未保存。请先指定要调整显示内容的一列。")
        }
        const checked = normalizeDisplayAction(input, this.#request.instruction)
        const action = completeDisplayAction(checked, pending?.partial)
        if (!action) return clarify("补充内容与上轮目标不一致，请重新说明列、条件和显示文字。")
        const result = applyDisplayEdit(original, action, this.#request.instruction, refs, action === checked ? undefined : pending?.partial)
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

    editSubview(plan: EditPlan): AssistantBlock {
        const { original, remainder, count } = this.#editor
        const [action] = plan.actions
        const clarify = { kind: "question" as const, text: "请单独指定要查看明细的图表或指标卡，保留其他组件。", options: [] }
        if (this.accepted || count || original?.version !== 2 || action?.kind !== "subview" || plan.actions.length !== 1) return clarify
        const result = planSubview(original, action, this.#scope)
        if ("kind" in result) return result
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
        if (this.accepted || count || remainder || original?.version !== 2 || !original.actions ||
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

    // Give the planner one opportunity to resolve contradictory roles before compiling an edit.
    planConflict({ actions }: EditPlan) {
        const document = this.#editor.protectedDraft.current
        if (document?.version !== 2) return
        for (const action of actions) {
            if (action.kind !== "update" && action.kind !== "rename") continue
            const item = document.components.find(c => c.id === action.targetId)
            if (!item) continue
            if (action.kind === "update" && action.aspect === "links" && actions.length === 2) {
                const detail = actions.find(a => a.kind === "addRowDetail")
                if (detail && !detail.linkFromId) {
                    return { reason: "row_detail_link", targetId: detail.targetId, linkFromId: item.id } as const
                }
            }
            if (action.kind === "update" && action.aspect === "analysis" && item.type !== "chart") {
                return { reason: "chart_analysis_only", targetId: item.id, aspect: item.type === "table" ? "recordView" : "presentation" }
            }
            if (action.kind === "rename" && item.type === "table" && (
                actions.some(a => a.kind === "update" && a.aspect === "recordView" && a.targetId === item.id) ||
                item.recordView && document.queries.find(q => q.id === item.queryId)?.fields.includes(action.title)
            )) return { reason: "record_title", targetId: item.id, aspect: "recordView" }
        }
    }

    preparePlan(plan: EditPlan) {
        const { protectedDraft, remainder, count, original } = this.#editor
        if (!remainder && !count && original?.version === 2 && protectedDraft.current?.version === 2) {
            const stopped = preflightEdit(protectedDraft.current, plan)
            if (stopped) return stopped
            for (const action of plan.actions) {
                if ((action.kind !== "addView" && action.kind !== "changeView") || action.chartType !== "scatter") continue
                const binding = getWorkspaceComponentBinding(original, action.targetId)
                if (binding.component.type !== "chart") continue
                try {
                    validateWorkspaceComponentBinding({ ...binding, component: { ...binding.component, chartType: "scatter" } }, this.#scope.bindings)
                } catch (error) {
                    if (!(error instanceof ServiceError) || error.reason !== "workspace_invalid_chart_binding") throw error
                    return { kind: "question" as const, text: "散点图需要两个数值字段。请指定横轴和纵轴分别使用哪个数值字段。", options: [] }
                }
            }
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
                    const detail = edit.document.components.find(c =>
                        c.type === "detail" && "rowFrom" in c && c.rowFrom?.componentId === rowDetail.targetId)
                    if (!detail) return { kind: "question" as const, text: "请确认需要查看详情的表格。", options: [] }
                    try {
                        validateWorkspaceComponentBinding(getWorkspaceComponentBinding(edit.document, detail.id), this.#scope.bindings)
                    } catch (error) {
                        if (!(error instanceof ServiceError)) throw error
                        return { kind: "question" as const, text: "这张表的行详情需要可筛选的文本或整数单列主键。请确认字段权限和查询条件。", options: [] }
                    }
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
    }

    propose(proposal: Proposal): readonly WorkspaceDraftIssue[] {
        const visible = this.#editor.remainder ? undefined : this.#editor.protectedDraft.current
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
        const checked = this.validate(proposal, false, isolated)
        if (!Array.isArray(checked)) {
            const before = this.#editor.original
            const baseline = isolated ?? this.#prefix?.base ?? before
            if (this.#prefix?.concrete.actions.length && (checked.document.version !== 2 ||
                compilePresentation(checked.document, this.#prefix.concrete)?.kind !== "text")) {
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
            } else if (this.#plan && baseline?.version === 2 && checked.mode === "edit" && !matchesPlan(baseline, checked.document, this.#plan, batch?.operations)) {
                if (redundantViews(baseline, checked.document, this.#plan)) {
                    return [{ code: "invalid_document", path: ["editPlan", "duplicate"], message: "已有相同的图表。" }]
                }
                return [{ code: "invalid_document", path: ["editPlan"], repairable: true, message: "实际变化与本轮意图不符。" }]
            }
            if (before && checked.mode === "edit" && this.#plan?.actions.length === 1 && this.#plan.actions.every((a) =>
                a.kind === "update" && a.aspect === "columns" && a.effect === "style" && confirmsStyle(before, checked.document, a.targetId, this.#request.instruction))) {
                checked.styleConfirmed = true
            }
            this.accepted = checked
            return []
        }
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
                const preflight = this.validate({ ...proposal, candidate: complete }, true)
                if (Array.isArray(preflight)) {
                    const question = preflight.find((issue) => issue.code === "unconfirmed_query_value")
                    return question ? [question] : checked
                }
                this.#retryScope = scope
                return [{ ...checked[0], path: ["components", "queryId"], repairable: true }]
            }
        }
        const probe = presentationProbe(proposal, checked)
        if (!probe || Array.isArray(this.validate(probe))) return checked
        return checked.map((issue) => ({ ...issue, repairable: true }))
    }

    private validate({ mode, candidate, presentation }: Proposal, probe = false, isolated?: WorkspaceDocument): CandidateBlock | WorkspaceDraftIssue[] {
        const { count, remainder } = this.#editor
        if (this.accepted || (count && (mode !== "count" || presentation))) return invalidTarget()
        const base = isolated ? redactFilters(isolated) : this.#editor.protectedDraft
        const edit = mode === "operations"
            ? prepareWorkspaceEdit(base.current, candidate, !!remainder, this.#plan) : undefined
        // New projections require the scoped column operation and its metadata evidence checks.
        if (this.#plan?.actions.some((action) => action.kind === "update" && action.aspect === "appendFields") &&
            (edit?.target.type !== "table.columns" || !edit.target.appendFields?.length)) return invalidTarget()
        const insertion = edit?.insertion
        const protectedDraft = insertion ? redactFilters(insertion.base) : base
        const previous = insertion ? undefined : isolated ? new Map(isolated.queries.map(q => [q.id, q])) : this.#editor.previous
        const { current } = protectedDraft
        let document: unknown = candidate
        let references: ActionReference[] | undefined
        let target
        if (mode === "create") {
            if (candidate.version !== 2) return [{ code: "invalid_document", path: ["version"], message: "新工作台需要 v2。" }]
        } else if (!current) {
            return invalidTarget()
        } else if (mode === "count") {
            // Some providers use the selected-card tool for a single planned KPI change.
            // The verified plan is the only source of the target, never an ID supplied in the patch.
            let targetCount = count
            if (!targetCount) {
                const [action] = this.#plan?.actions ?? []
                if (this.#plan?.actions.length !== 1 || action?.kind !== "update" || action.aspect !== "presentation" ||
                    current.version !== 2 || !("kpi" in candidate) || Object.keys(candidate).some(k => k !== "title" && k !== "kpi")) return invalidTarget()
                const card = current.components.find(c => c.id === action.targetId)
                if (card?.type !== "count" || "title" in candidate && candidate.title !== card.title) return invalidTarget()
                targetCount = prepareCountEdit(current, card.id)
            }
            const result = applyCountEdit(targetCount, candidate)
            if ("issues" in result) return [...result.issues]
            document = result.document
        } else if (mode === "operations") {
            if (!edit) {
                const action = this.#plan?.actions.length === 1 && this.#plan.actions[0]
                const batch = workspaceOperationsSchema.safeParse(candidate).data
                const patch = batch?.operations.length === 1 && batch.operations[0]
                if (!remainder && action && action.kind === "update" && patch && patch.type === "component.update" &&
                    !batch?.placement && patch.componentId === action.targetId && sameComponentUpdate(current, patch)) {
                    const component = current.version === 2 && current.components.find(item => item.id === patch.componentId)
                    const allowed = component ? updateProperties(component, action.aspect) : []
                    const keys = Object.keys(patch.changes)
                    if (!keys.length || !keys.every(key => allowed.includes(key))) {
                        return [{ code: "invalid_document", path: ["editPlan"], repairable: true, message: "补丁没有对应本轮计划要求修改的属性。" }]
                    }
                    return [{ code: "invalid_document", path: ["editPlan", "unchanged"], message: "当前配置没有变化。" }]
                }
                return invalidTarget()
            }
            document = edit.document
            target = edit.target
            if (target.type === "table.columns" && target.appendFields) {
                if (this.#editor.remainder) return invalidTarget()
                const { query } = getWorkspaceComponentBinding(current, target.componentId)
                const observed = this.evidence.observedColumns(query.datasourceId, query.table)
                if (!target.appendFields.every((field) => observed?.has(field))) {
                    return [{ code: "invalid_binding", path: ["queries", "fields"], message: "追加列前必须先核实该表的字段。" }]
                }
            }
        } else if (this.#editor.remainder || candidate.version !== current.version) {
            return invalidTarget()
        }
        const create = mode === "create"
        if (create || mode === "replace") {
            const proposal = prepareProposal(mode === "replace" && current ? retainChartConfig(current, candidate) : candidate, this.#scope)
            if (!proposal && "actions" in candidate) return [{ code: "invalid_binding", path: ["actions"],
                message: "请核实该来源已开放的操作、原表及字段，仅提交操作引用和表格触发器。" }]
            if (!proposal) return [{ code: "invalid_binding", path: ["components", "rowsFrom"],
                message: "请核实同源父子原表和关系，仅提交父组件 ID 与关系 ID。无法联动时保留原表并说明限制。" }]
            document = proposal.document
            references = proposal.actions
        }
        const plannedCounts = this.#plan?.actions.flatMap(action =>
            action.kind === "update" && action.aspect === "countFilters" ? [action.targetId] : [])
        const checked = checkDraft(
            document,
            create ? redactFilters(undefined) : protectedDraft,
            this.#scope.bindings,
            this.#request,
            count?.component.id,
            create ? undefined : previous,
            target,
            !create && !insertion && !remainder && plannedCounts?.length === 1 ? plannedCounts[0] : undefined,
        )
        if ("issues" in checked) return checked.issues
        if ((mode === "replace" || mode === "create") && checked.document.version === 2 &&
            checked.document.components.some((component) => component.type === "table" && component.views)) return invalidTarget()
        if (mode === "replace" && current) {
            retainPrivateColumns(current, checked.document)
            if (current.version === 2 && checked.document.version === 2) {
                for (const next of checked.document.components) {
                    const prior = current.components.find((item) => item.id === next.id && item.type === next.type)
                    if (prior?.layout && !next.layout) next.layout = prior.layout
                    if (prior && "transforms" in prior && prior.transforms && next.type !== "count" && next.type !== "placeholder") {
                        next.transforms = prior.transforms
                    }
                }
                // Recheck constraints that depend on restored bindings, including chart time units.
                if (!workspaceDocumentSchema.safeParse(checked.document).success) return invalidTarget()
            }
        }
        if (references) {
            const bound = bindActions(checked.document, references, this.#scope)
            if (!bound) return [{ code: "invalid_binding", path: ["actions"], message: "请核实该操作的授权、表格和字段。" }]
            checked.document = bound
        }
        if (!insertion && (mode === "replace" || target?.type === "structure") && this.#editor.original && losesParentConstraint(this.#editor.original, checked.document)) {
            return [{ code: "invalid_binding", path: ["components", "rowsFrom"], message: "移除联动时不能把子表同时改为独立查询。" }]
        }
        // Check from the candidate side too. Replacing both IDs must not let a new mapping
        // inherit evidence from the previously saved relation.
        if (!count && checked.document.version === 2) {
            for (const item of checked.document.components) {
                if (item.type !== "table" || !item.rowsFrom) continue
                const old = !create && current?.version === 2 ? current.components.find((prior) => prior.id === item.id) : undefined
                if (old?.type === "table" && old.queryId === item.queryId &&
                    old.rowsFrom?.mappingFingerprint === item.rowsFrom.mappingFingerprint &&
                    old.rowsFrom.componentId === item.rowsFrom.componentId) continue
                const binding = getWorkspaceComponentBinding(checked.document, item.id)
                const { datasourceId, table } = binding.query
                if (!binding.parent || !this.evidence.observedMapping(datasourceId, binding.parent.query.table, table, item.rowsFrom)) {
                    return [{ code: "invalid_binding", path: ["components", "rowsFrom"], message: "绑定前请核实两表的关联字段。" }]
                }
            }
        }
        const retained = create || insertion ? undefined : this.#editor.original
        const known = this.evidence.project(this.#scope.bindings, retained, count?.component.id)
        if (!count && checked.document.version === 2) {
            for (const { action, query } of changedActionBindings(checked.document, create ? undefined : this.#editor.original)) {
                if (!this.evidence.observedAction(action, query)) {
                    return [{ code: "invalid_binding", path: ["actions"], message: "请先查询该来源的操作目录并核实所需字段。" }]
                }
            }
            for (const action of checked.document.actions ?? []) {
                const binding = resolveAction(this.#scope, checked.document, action)
                if (binding?.bindingFingerprint !== action.bindingFingerprint) return invalidTarget()
            }
        }
        try {
            // checkDraft already validated the restored SQL against the full
            // authorized schema. Reusing that exact binding never grants its
            // private dependencies to a new query, even in a mixed batch.
            const observed = new Set(checked.document.queries.filter(q =>
                !q.sql || !retained || previous?.get(q.id)?.sql !== q.sql).map(q => q.id))
            if (count) {
                const binding = getWorkspaceComponentBinding(checked.document, count.component.id)
                if (observed.has(binding.query.id)) validateWorkspaceComponentBinding(binding, known)
            } else validateWorkspaceBindings(checked.document, known, create ? undefined : previous, observed)
        } catch {
            // Only after the complete plan has passed the authorized schema.
            // Never infer a source, choose another field or expand a hidden binding.
            const addition = mode === "operations" && additionScope(candidate)
            const missingPages = addition ? this.missingPages(addition.queries) : undefined
            return [{ code: "invalid_binding", path: ["queries", "fields"], message: "新增绑定需要已核实的字段和关系。", missingPages }]
        }
        const question = unconfirmedChartValues(checked.proposed, create ? null : current, this.#request, this.#plan) ??
            unconfirmedQueryValue(checked.proposed, protectedDraft.values, this.#scope.bindings, this.#request, count?.component.id)
        if (question) {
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
        const result = insertion ? mergeInsertion(remainder ?? this.#editor.original, checked.document, insertion.placement)
            : !create && remainder ? restoreUntouched(remainder, checked.document) : checked.document
        if (!result) return invalidTarget()
        if (!respectsOwnership(create ? undefined : remainder ?? this.#editor.original, result)) {
            return [{ code: "invalid_document", path: ["components"], message: "各业务块相互独立。请使用所属组件的明细入口，不能操作其他业务块。" }]
        }
        return { kind: "draft", mode: create ? "create" : "edit", document: result, ...(presentation && { presentation }) }
    }

    private missingPages(queries: NonNullable<ReturnType<typeof additionScope>>["queries"]) {
        const pages = new Map<string, { sourceId: string; tableName: string; cursor: number }>()
        for (const { datasourceId: sourceId, table: tableName, metrics, dimensions, timeField, filters } of queries) {
            const dataset = this.#scope.getDataset(sourceId, tableName)
            if (!dataset) return
            const known = this.evidence.observedColumns(sourceId, tableName)
            for (const field of [...metrics.map((m) => m.field), ...dimensions, timeField, ...filters.map((f) => f.field)]) {
                if (!field || known?.has(field)) continue
                const index = dataset.columns.findIndex((column) => column.name === field)
                if (index < 0) return
                const cursor = index - index % datasetPageSize
                pages.set(JSON.stringify([sourceId, tableName, cursor]), { sourceId, tableName, cursor })
            }
        }
        return pages.size ? [...pages.values()] : undefined
    }
}
