import { changedActionBindings, triggerQuery } from "../actions/bindings.js"
import { retainPrivateColumns } from "./table-presentation.js"
import { resolveRowsRelation } from "../datasources/related-rows.js"
import type { ActionReference } from "../../shared/schemas/action-binding.js"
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
import { applyCountEdit, prepareCountEdit } from "./workspace-count-edit.js"
import { prepareWorkspaceEdit } from "./workspace-edit.js"
import { redactFilters } from "./workspace-filter-values.js"

export type CandidateBlock = Extract<AssistantBlock, { kind: "draft" }>

/** Expose references, never the server's mapping snapshot. */
export function describeForModel(document: WorkspaceDocument) {
    const { version, title, description, queries, components } = document
    if (version === 1) return { version, title, description, queries, components }
    const actions = document.actions?.map(({ id, operation, version, trigger }) => ({ id, operation, version, trigger }))
    return { version, title, description, queries, ...(actions && { actions }), components: components.map((component) => {
        if (component.type !== "table") return component
        const { columns, computed, views: _views, rowsFrom, ...base } = component
        const hidden = new Set(computed?.filter((item) => item.operation === "status").map((item) => item.field))
        const safeComputed = computed?.filter((item) => !hidden.has(item.field)).map((item) => {
            if (item.operation !== "concat") return item
            const { separator: _separator, ...rest } = item
            return rest
        })
        const projected = columns?.filter(({ field }) => !hidden.has(field)).map(({ dictionary: _dictionary, rules: _rules, hint: _hint, ...publicColumn }) => publicColumn)
            .filter((item) => Object.keys(item).length > 1)
        return {
            ...base,
            ...(safeComputed?.length && { computed: safeComputed }),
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
    accepted?: CandidateBlock

    constructor(editor: Editor, scope: GenerationScope, request: DraftRequest) {
        this.#editor = editor
        this.#scope = scope
        this.#request = request
    }

    propose(proposal: Proposal): readonly WorkspaceDraftIssue[] {
        const checked = this.validate(proposal)
        if (!Array.isArray(checked)) {
            this.accepted = checked
            return []
        }
        const probe = presentationProbe(proposal, checked)
        if (!probe || Array.isArray(this.validate(probe))) return checked
        return checked.map((issue) => ({ ...issue, repairable: true }))
    }

    private validate({ mode, candidate, presentation }: Proposal): CandidateBlock | WorkspaceDraftIssue[] {
        const { protectedDraft, count, previous } = this.#editor
        if (this.accepted || (count && (mode !== "count" || presentation))) return invalidTarget()
        const { current } = protectedDraft
        let document: unknown = candidate
        let references: ActionReference[] | undefined
        let target
        if (mode === "create") {
            if (candidate.version !== 2) return [{ code: "invalid_document", path: ["version"], message: "新工作台需要 v2。" }]
        } else if (!current) {
            return invalidTarget()
        } else if (mode === "count") {
            if (!count) return invalidTarget()
            const result = applyCountEdit(count, candidate)
            if ("issues" in result) return [...result.issues]
            document = result.document
        } else if (mode === "operations") {
            const edit = prepareWorkspaceEdit(current, candidate)
            if (!edit) return invalidTarget()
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
            const proposal = prepareProposal(candidate, this.#scope)
            if (!proposal && "actions" in candidate) return [{ code: "invalid_binding", path: ["actions"],
                message: "请核实该来源已开放的操作、原表及字段，仅提交操作引用和表格触发器。" }]
            if (!proposal) return [{ code: "invalid_binding", path: ["components", "rowsFrom"],
                message: "请核实同源父子原表和关系，仅提交父组件 ID 与关系 ID。无法联动时保留原表并说明限制。" }]
            document = proposal.document
            references = proposal.actions
        }
        const checked = checkDraft(
            document,
            create ? redactFilters(undefined) : protectedDraft,
            this.#scope.bindings,
            this.#request,
            count?.component.id,
            create ? undefined : previous,
            target,
        )
        if ("issues" in checked) return checked.issues
        if ((mode === "replace" || mode === "create") && checked.document.version === 2 &&
            checked.document.components.some((component) => component.type === "table" && component.views)) return invalidTarget()
        if (mode === "replace" && current) retainPrivateColumns(current, checked.document)
        if (references) {
            const bound = bindActions(checked.document, references, this.#scope)
            if (!bound) return [{ code: "invalid_binding", path: ["actions"], message: "请核实该操作的授权、表格和字段。" }]
            checked.document = bound
        }
        if (mode === "replace" && this.#editor.original && losesParentConstraint(this.#editor.original, checked.document)) {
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
        const known = this.evidence.project(this.#scope.bindings, create ? undefined : current ?? undefined, count?.component.id)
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
            if (count) validateWorkspaceComponentBinding(getWorkspaceComponentBinding(checked.document, count.component.id), known)
            else validateWorkspaceBindings(checked.document, known, create ? undefined : previous)
        } catch {
            return [{ code: "invalid_binding", path: ["queries", "fields"], message: "新增绑定需要已核实的字段和关系。" }]
        }
        if (!count) {
            const question = unconfirmedQueryValue(checked.proposed, protectedDraft.values, known, this.#request)
            if (question) return [question]
        }
        const result = !create && this.#editor.remainder ? restoreUntouched(this.#editor.remainder, checked.document) : checked.document
        return { kind: "draft", mode: create ? "create" : "edit", document: result, ...(presentation && { presentation }) }
    }
}
