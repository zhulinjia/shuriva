import { isDeepStrictEqual } from "node:util"
import { blockOwner, containingSubview } from "../../shared/workspace-subviews.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { planningCapabilities } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { ServiceError } from "../errors.js"
import { getWorkspaceComponentBinding } from "../workspaces/runtime-validation.js"
import { assertOrdinaryTransformWrite } from "../workspaces/transform-policy.js"
import type { EditPlan } from "./schemas/edit-plan.js"

type Component = Exclude<WorkspaceDocument["components"][number], { type: "placeholder" }>
type Draft = Extract<AssistantBlock, { kind: "draft" }>
const links = ["rowFrom", "rowsFrom", "subview", "pageFilters", "panel", "form"] as const
const outside = new Set(["copy", "add", "addView", "addRowDetail", "subview", "remove", "removeAction", "place", "move", "workspace", ...links])

export function targetQuestion(shared = false): AssistantBlock {
    return { kind: "question", options: [], text: shared
        ? "这条查询还供其他组件使用，未修改。可以只调整当前组件的显示，或取消选中后调整共享查询。"
        : "当前只允许调整选中的组件，未应用这次修改。若要调整其他组件或页面结构，请先取消选中。" }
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
    const standalone = component.type === "table" && component.form?.standalone
    const binding = Object.fromEntries(links.filter(k => Object.hasOwn(component, k)).map(k => [k, Reflect.get(component, k)]))
    const visible = { ...component }
    for (const key of links) Reflect.deleteProperty(visible, key)
    const document: WorkspaceDocument = {
        version: full.version, title: "当前组件", description: "", queries: [query], components: [visible],
    }
    const context = {
        targetComponentId: id, queryId: query.id, queryReadOnly: shared || !!query.sql || !!standalone,
        ...(standalone && { standalone }),
        ...(parent && { parentType: parent.type }), ...(view && { container: view.mode }),
        scope: "仅调整当前组件，保留其归属和查询绑定。其他组件和页面结构不可编辑。",
    }
    // Candidate builders may normalize nested values. Never alias the comparison baseline.
    return { full, component, document: structuredClone(document), query, shared, binding, context }
}

export type EditProjection = ReturnType<typeof projectTarget>

/** A client-supplied draft cannot grant a query access to private JOIN dependencies. */
export function matchesSavedSql(projection: EditProjection, saved?: WorkspaceDocument) {
    if (!saved) return false
    const original = saved.components.find(component => component.id === projection.component.id)
    const prior = original && original.type !== "placeholder" ? saved.queries.find(query => query.id === original.queryId) : undefined
    if (!prior?.sql && !projection.query.sql) return false
    if (!prior?.sql || !isDeepStrictEqual(prior, projection.query)) {
        throw new ServiceError("invalid_input", "当前组件的 SQL 绑定已变化，请刷新工作台后重试。", "ai_binding_unavailable")
    }
    return true
}

export function targetCapabilities(projection: EditProjection, available: Record<string, string[]>) {
    const { targetComponentId, queryReadOnly } = projection.context
    const actual = projection.context.standalone ? planningCapabilities([projection.component], projection.full) : available
    const edits = actual[targetComponentId] ?? []
    return { [targetComponentId]: edits.filter(op => !outside.has(op) && !(queryReadOnly && op === "appendFields")) }
}

export function outsideTarget(plan: EditPlan, id: string) {
    return plan.actions.some(action =>
        "targetId" in action && action.targetId !== id ||
        "targetIds" in action && action.targetIds?.some(target => target !== id) ||
        outside.has(action.kind) || action.kind === "update" && outside.has(action.aspect) ||
        action.kind === "tableColumns" && action.part === "subview")
}

function preservesBinding(before: Component, after: Component) {
    return before.id === after.id && before.type === after.type && before.queryId === after.queryId &&
        before.layout?.hidden === after.layout?.hidden && !links.some(k => Reflect.get(after, k) !== undefined)
}

/** One merge gate covers planned edits, direct tool calls, display rules and validation repairs. */
export function restoreTarget(target: EditProjection, draft: Draft): AssistantBlock {
    const { full, document, query, component, binding, shared } = target
    const after = draft.document
    const [updated] = after.components
    const [next] = after.queries
    if (draft.mode !== "edit" || after.components.length !== 1 || after.queries.length !== 1 ||
        !updated || updated.type === "placeholder" || !preservesBinding(component, updated) ||
        after.title !== document.title || after.description !== document.description ||
        after.actions?.length || after.apiActions?.length || after.sqlActions?.length ||
        !next || next.id !== query.id || next.datasourceId !== query.datasourceId || next.table !== query.table ||
        next.sql !== query.sql || !isDeepStrictEqual(next.api, query.api) || !isDeepStrictEqual(next.lookup, query.lookup)) {
        return targetQuestion()
    }
    if (target.context.queryReadOnly && !isDeepStrictEqual(query, next)) return targetQuestion(shared)
    const merged = workspaceDocumentSchema.safeParse({
        ...full, components: full.components.map(c => c.id === component.id ? { ...updated, ...binding } : c),
        queries: full.queries.map(q => q.id === query.id ? next : q),
    })
    if (!merged.success) return targetQuestion()
    try {
        assertOrdinaryTransformWrite(full, merged.data, true)
        for (const item of merged.data.components) {
            if (item.id === component.id || blockOwner(item) === component.id) getWorkspaceComponentBinding(merged.data, item.id)
        }
    } catch { return targetQuestion() }
    return { ...draft, document: merged.data }
}
