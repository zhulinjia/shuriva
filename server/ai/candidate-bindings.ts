import { isDeepStrictEqual } from "node:util"
import { componentOrder, layoutNodes, layoutRoot, layoutIssue, syncLayout } from "../../shared/workspace-layout.js"
import type { EditTarget } from "../workspaces/editing/operations.js"
import { modelLayout } from "./layout-context.js"
import { bindApiActions } from "./api-bindings.js"
import { restoreOwnedViews } from "./subview-plan.js"
import { triggerQuery } from "../actions/bindings.js"
import { retainPrivateColumns } from "./table-presentation.js"
import { retainChartConfig } from "./chart-config.js"
import type { ActionReference } from "../../shared/schemas/action-binding.js"
import { workspaceDocumentSchema, workspaceProposalSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { changedBindingQueries } from "../workspaces/bindings.js"
import type { BindingEvidence } from "./binding-evidence.js"
import type { GenerationScope } from "./generation-sources.js"
import type { Proposal } from "./schemas/workspace-tool-input.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { draftIssue, draftSchemaIssues } from "./validation-feedback.js"
import { resolveMapping } from "./candidate-editor.js"

export function invalidTarget(): WorkspaceDraftIssue[] {
    return [draftIssue("invalid_document", ["operations"], "候选操作超出本轮编辑范围。请核对本轮目标和操作类型。")]
}

/** Resolve visible mappings now. Action policies require restored filter values, which only checkDraft can provide. */
function prepareProposal(candidate: Proposal["candidate"], scope: GenerationScope): { document: object; actions?: ActionReference[] } | WorkspaceDraftIssue[] {
    // The fast path below delegates validation to the persisted document schema.
    // Model proposals cannot install browser bindings directly.
    if (Array.isArray(candidate.components) && candidate.components.some((item) =>
        item && typeof item === "object" && "transforms" in item)) {
        return [draftIssue("invalid_document", ["components"], "组件包含服务端管理的私有属性。只能提交公开组件协议中声明的属性。")]
    }
    if (!("actions" in candidate) && (!Array.isArray(candidate.components) ||
        !candidate.components.some((item: unknown) => item && typeof item === "object" && "rowsFrom" in item))) return { document: candidate }
    const parsed = workspaceProposalSchema.safeParse(candidate)
    if (!parsed.success) return draftSchemaIssues(parsed.error)
    const { components, actions, ...document } = parsed.data
    const result = []
    for (const [index, item] of components.entries()) {
        if (item.type !== "table" || !item.rowsFrom) {
            result.push(item)
            continue
        }
        const query = document.queries.find(({ id }) => id === item.queryId)
        const mapping = query && resolveMapping(scope, query.datasourceId, query.table, item.rowsFrom.relationId)
        if (!mapping) return [draftIssue("invalid_binding", ["components", index, "rowsFrom", "relationId"],
            "请核实同源父子原表和关系，仅提交已核实的父组件 ID 与关系 ID。")]
        result.push({ ...item, rowsFrom: { ...item.rowsFrom, ...mapping } })
    }
    return { document: { ...document, components: result }, actions }
}

function bindActions(document: WorkspaceDocument, references: ActionReference[], scope: GenerationScope) {
    try {
        const actions = references.map((ref) => scope.actionBinding(ref, triggerQuery(document, ref)))
        return workspaceDocumentSchema.parse({ ...document, actions })
    } catch {
        return
    }
}

/** A replacement may delete a child, but cannot disguise an unbound read as a rename. */
export function losesParentConstraint(before: WorkspaceDocument, after: WorkspaceDocument) {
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

export function bindProposal({ mode, candidate }: Proposal, current: WorkspaceDocument | null,
    scope: GenerationScope, evidence: BindingEvidence): { document: object; references?: ActionReference[] } | WorkspaceDraftIssue[] {
    const create = mode === "create"
    // Preserve prior operation bindings verbatim. A new workspace may use only references
    // actually returned by the current turn's authorized discovery tool.
    const apiActions = create ? bindApiActions(candidate.apiActions, evidence) : current?.apiActions
    if ("apiActions" in candidate && (!create || !apiActions)) {
        return [draftIssue("invalid_binding", ["apiActions"], "只能在新建工作台时提交本轮已核实的接口操作引用。")]
    }
    const proposal = prepareProposal(mode === "replace" && current ? retainChartConfig(current, candidate) : candidate, scope)
    if (Array.isArray(proposal)) return proposal
    const bound = apiActions ? { ...proposal.document, apiActions } : proposal.document
    const document = mode === "replace" && current ? restoreOwnedViews(current, bound) : bound
    return document ? { document, references: proposal.actions } : invalidTarget()
}

export function restoreBindings(document: WorkspaceDocument, mode: Proposal["mode"], current: WorkspaceDocument | null,
    references: ActionReference[] | undefined, scope: GenerationScope, target?: EditTarget): WorkspaceDocument | WorkspaceDraftIssue[] {
    if ((mode === "replace" || mode === "create") &&
        document.components.some((component) => component.type === "table" && component.views && !component.subview)) return invalidTarget()
    const suppliedLayout = document.layout
    if (mode === "replace" && current?.layout && !document.layout) {
        document.layout = structuredClone(current.layout)
        syncLayout(document)
    }
    // Restore only a projected tab whose original group still has members in this panel.
    if ((mode === "replace" || mode === "operations") && current?.layout && suppliedLayout) {
        // Moving every child out does not change a panel's identity. When a replacement
        // recreates the panel, require shared members before carrying over private labels.
        const replaced = target && new Set(target.operations.flatMap(op => op.type === "layout.replace"
            ? layoutNodes(op.layout).flatMap(n => n.type === "panel" ? [n.id] : []) : []))
        const panels = new Map(layoutNodes(current.layout).flatMap(node => node.type === "panel" ? [[node.id, node] as const] : []))
        const projected = new Map(layoutNodes(modelLayout(current)).flatMap(node => node.type === "panel" ? [[node.id, node] as const] : []))
        for (const next of layoutNodes(suppliedLayout)) {
            if (next.type !== "panel") continue
            const prior = panels.get(next.id)
            const visible = projected.get(next.id)
            if (!prior || !visible) continue
            const members = new Set(componentOrder(next))
            const retainedPanel = replaced && !replaced.has(next.id)
            if (retainedPanel || componentOrder(prior).some(id => members.has(id))) {
                if (prior.text && next.text === undefined) next.text = prior.text
                if (next.title === visible.title) next.title = prior.title
            }
            for (const tab of new Set(visible.children.map(c => c.tab))) {
                if (!tab) continue
                const original = prior.children.filter((_, i) => visible.children[i]?.tab === tab)
                const raw = original[0]?.tab
                if (!raw || tab === raw) continue
                const group = next.children.filter(c => c.tab === tab)
                if (!group.length) continue
                const retained = new Set(group.flatMap(componentOrder))
                if (!retainedPanel && !original.some(c => componentOrder(c).some(id => retained.has(id)))) return invalidTarget()
                for (const child of group) child.tab = raw
            }
        }
        if (layoutIssue(document)) return invalidTarget()
    }
    if (mode === "replace" && current) {
        // Echoing the automatic root during a title-only edit must not pin a new layout.
        if (!current.layout && document.layout && isDeepStrictEqual(document.layout, layoutRoot({ components: document.components }))) {
            delete document.layout
        }
        retainPrivateColumns(current, document)
        for (const next of document.components) {
            const prior = current.components.find((item) => item.id === next.id && item.type === next.type)
            if (prior?.layout && !next.layout) next.layout = prior.layout
            if (prior && "transforms" in prior && prior.transforms && next.type !== "count" && next.type !== "placeholder") {
                next.transforms = prior.transforms
            }
        }
        // Recheck constraints that depend on restored bindings, including chart time units.
        if (!workspaceDocumentSchema.safeParse(document).success) return invalidTarget()
    }
    if (references) {
        const bound = bindActions(document, references, scope)
        if (!bound) return [draftIssue("invalid_binding", ["actions"], "请核实该操作的授权、表格和字段。")]
        return bound
    }
    return document
}
