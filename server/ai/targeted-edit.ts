import { applyLayout, layoutRoot, findNode } from "../../shared/workspace-layout.js"
import { isDeepStrictEqual } from "node:util"
import { blockOwner, containingSubview } from "../../shared/workspace-subviews.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { planningCapabilities, recordEntryVisibility } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { ServiceError } from "../errors.js"
import { verifyControlDefaults } from "./workspace-filter-values.js"
import { getWorkspaceComponentBinding, validateWorkspaceComponentBinding, type WorkspaceBindingSources } from "../workspaces/runtime-validation.js"
import { assertOrdinaryTransformWrite } from "../workspaces/transform-policy.js"
import type { ConcreteEdits } from "../workspaces/editing/schemas/edit-commands.js"

type Component = Exclude<WorkspaceDocument["components"][number], { type: "placeholder" }>
type Draft = Extract<AssistantBlock, { kind: "draft" }>
const links = ["rowFrom", "rowsFrom", "subview", "pageFilters", "form"] as const
const outside = new Set(["copy", "borrowLayout", "add", "addView", "addRowDetail", "subview", "remove", "removeAction", "place", "move", "workspace", ...links])

export function targetQuestion(shared = false): AssistantBlock {
    return { kind: "question", options: [], text: shared
        ? "这条查询还供其他组件使用，未修改。可以只调整当前组件的显示，或取消选中后调整共享查询。"
        : "当前只允许调整选中的组件，未应用这次修改。若要调整表单绑定、可编辑字段、批量范围或页面结构，请先取消选中。" }
}

/** Relationships stay in the server's document. The normal planner sees one directly editable block. */
export function projectTarget(full: WorkspaceDocument, id: string) {
    const component = full.components.find(c => c.id === id)
    if (!component || component.type === "placeholder") throw new ServiceError("invalid_input", "请重新选择可调整的业务组件。")
    const query = full.queries.find(q => q.id === component.queryId)
    if (!query) throw new ServiceError("invalid_input", "当前组件缺少查询绑定。")
    const shared = full.components.some(c => c.type !== "placeholder" && c.id !== id && c.queryId === query.id)
    const owner = blockOwner(component)
    const parent = full.components.find(c => c.id === owner)
    const view = containingSubview(full, component)
    const form = component.type === "table" ? component.form : undefined
    const standalone = form?.standalone
    const entry = form?.updateEntry
    const binding = Object.fromEntries(links.filter(k => Object.hasOwn(component, k)).map(k => [k, Reflect.get(component, k)]))
    const visible = { ...component }
    for (const key of links) Reflect.deleteProperty(visible, key)
    const document: WorkspaceDocument = {
        version: full.version, title: "当前组件", description: "", queries: [query], components: [visible],
    }
    const leaf = full.layout && findNode(full.layout, component.id)
    if (leaf?.type === "component") {
        const { tab: _tab, ...size } = leaf
        document.layout = { ...layoutRoot(document), children: [size] }
    }
    const context = {
        // A form's query also fixes the scope of its writes. Do not let a
        // selected edit replace that scope while the binding is hidden.
        targetComponentId: id, queryId: query.id, queryReadOnly: shared || !!form,
        ...((entry === "toolbar" || entry === "both") && component.type === "table" &&
            recordEntryVisibility(component).row && { rowEdit: entry === "both" }),
        ...(standalone && { standalone }),
        ...(parent && { parentType: parent.type }), ...(view && { container: view.mode }),
        scope: "仅调整当前组件，保留其归属和查询绑定。其他组件和页面结构不可编辑。",
    }
    // Candidate builders may normalize nested values. Never alias the comparison baseline.
    return { full, component, document: structuredClone(document), query, shared, binding, context }
}

export type EditProjection = ReturnType<typeof projectTarget>

export function targetCapabilities(projection: EditProjection, available: Record<string, string[]>) {
    const { targetComponentId, queryReadOnly } = projection.context
    const actual = projection.component.type === "table" && projection.component.form
        ? planningCapabilities([projection.component], projection.full) : available
    const edits = actual[targetComponentId] ?? []
    const allowed = edits.filter(op => !outside.has(op) && (!blockOwner(projection.component) || op !== "resize") && !(queryReadOnly && op === "query"))
    if (projection.context.rowEdit !== undefined) allowed.push("rowEdit")
    return { [targetComponentId]: allowed }
}

export function outsideTarget(plan: ConcreteEdits) {
    return plan.actions.some(action =>
        outside.has(action.kind) ||
        action.kind === "tableColumns" && action.part === "subview")
}

export function wrongTarget(plan: ConcreteEdits, id: string) {
    return plan.actions.findIndex(action =>
        "targetId" in action && action.targetId !== id ||
        "targetIds" in action && action.targetIds?.some(target => target !== id))
}

function preservesBinding(before: Component, after: Component) {
    return before.id === after.id && before.type === after.type && before.queryId === after.queryId &&
        before.layout?.hidden === after.layout?.hidden && !links.some(k => Reflect.get(after, k) !== undefined)
}

/** One merge gate covers planned edits, direct tool calls, display rules and validation repairs. */
export function restoreTarget(target: EditProjection, draft: Draft, plan?: ConcreteEdits, sources?: WorkspaceBindingSources): AssistantBlock {
    const { full, document, query, component, binding, shared } = target
    const after = draft.document
    const [updated] = after.components
    const [next] = after.queries
    if (draft.mode !== "edit" || after.components.length !== 1 || after.queries.length !== 1 ||
        !updated || updated.type === "placeholder" || !preservesBinding(component, updated) ||
        after.title !== document.title || after.description !== document.description ||
        after.actions?.length || after.apiActions?.length || after.sqlActions?.length ||
        !next || next.id !== query.id || next.datasourceId !== query.datasourceId || next.table !== query.table ||
        !isDeepStrictEqual(next.api, query.api)) {
        return targetQuestion()
    }
    if (target.context.queryReadOnly && !isDeepStrictEqual(query, next)) return targetQuestion(shared)
    // Only a single locally compiled toggle can modify this protected
    // binding. Never accept a model-supplied form or combine with other edits.
    const action = plan?.actions[0]
    const restored = { ...updated, ...binding }
    if (action?.kind === "rowEdit") {
        if (plan?.actions.length !== 1 || action.targetId !== component.id || target.context.rowEdit === undefined ||
            component.type !== "table" || !component.form || !isDeepStrictEqual(after, document)) return targetQuestion()
        Object.assign(restored, { form: { ...component.form, updateEntry: action.enabled ? "both" : "toolbar" } })
    }
    let layout = full.layout
    if (!isDeepStrictEqual(document.layout, after.layout)) {
        const [leaf] = after.layout?.children ?? []
        const baseline = layoutRoot(document)
        if (leaf?.type !== "component" || leaf.componentId !== component.id || leaf.tab ||
            !isDeepStrictEqual(after.layout, { ...baseline, children: [leaf] }) ||
            !findNode(layoutRoot(full), component.id)) return targetQuestion()
        layout = applyLayout(layoutRoot(full), { type: "layout.patch", nodeId: component.id,
            changes: { weight: leaf.weight ?? null, basis: leaf.basis ?? null, height: leaf.height ?? null } })
    }
    const merged = workspaceDocumentSchema.safeParse({
        ...full, ...(layout && { layout }), components: full.components.map(c => c.id === component.id ? restored : c),
        queries: full.queries.map(q => q.id === query.id ? next : q),
    })
    if (!merged.success) return targetQuestion()
    try {
        verifyControlDefaults(full, merged.data, sources, component.id)
        assertOrdinaryTransformWrite(full, merged.data, true)
        const changed = !isDeepStrictEqual(query, next)
        for (const item of merged.data.components) {
            if (item.id !== component.id && blockOwner(item) !== component.id) continue
            const restoredBinding = getWorkspaceComponentBinding(merged.data, item.id)
            if (changed) {
                if (!sources) return targetQuestion()
                validateWorkspaceComponentBinding(restoredBinding, sources)
            }
        }
    } catch { return targetQuestion() }
    return { ...draft, document: merged.data }
}
