import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { containingSubview, ownedBlocks, subviewOf } from "../../shared/workspace-subviews.js"
import { workspaceV2DocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { WORKSPACE_QUERY_FIELD_LIMIT } from "../../shared/schemas/table-query.js"
import type { GenerationScope } from "./generation-sources.js"
import type { EditPlan } from "./schemas/edit-plan.js"

type Document = Extract<WorkspaceDocument, { version: 2 }>
type Action = Extract<EditPlan["actions"][number], { kind: "subview" }>

export function describeSubview(document: Document, ownerId: string) {
    const children = ownedBlocks(document, ownerId)
    const current = subviewOf(children[0])
    if (!current) return null
    return { ...current, fields: children.flatMap(c => c.type === "placeholder" ? [] :
        document.queries.find(q => q.id === c.queryId)?.fields ?? []) }
}

const clarify = (text: string) => ({ kind: "question" as const, text, options: [] })

// Only the owner is addressable. IDs, query, records and predicates never come from the model.
export function planSubview(original: Document, action: Action, scope: GenerationScope) {
    const owner = original.components.find(c => c.id === action.targetId)
    if (!owner || (owner.type !== "chart" && owner.type !== "metric" && owner.type !== "count") || owner.subview) {
        return clarify("请指定要打开明细的图表或指标卡。原有列表保持不变。")
    }
    const base = original.queries.find(q => q.id === owner.queryId)
    const dataset = base && scope.getDataset(base.datasourceId, base.table)
    if (!base || !dataset) return clarify("请确认该组件的明细数据源和读取权限。")
    const group = ownedBlocks(original, owner.id)
    const prior = group[0]
    if (group.length > 1 || prior && (prior.type !== "table" || !("subview" in prior) || !prior.subview)) {
        return clarify("该入口已有多个或其他类型的明细，请先指定要调整的内容。")
    }
    const previous = prior && original.queries.find(q => q.id === prior.queryId)
    if (action.remove) {
        if (!prior) return { kind: "text" as const, refs: [], text: "这个组件还没有单独的明细入口。" }
        if (action.fields || action.title || action.mode) return clarify("请确认是移除入口还是修改明细。")
        const parsed = workspaceV2DocumentSchema.safeParse({
            ...original, queries: original.queries.filter(q => q.id !== prior.queryId),
            components: original.components.filter(c => c.id !== prior.id && !(c.type === "detail" && c.rowFrom?.componentId === prior.id)),
        })
        return parsed.success ? parsed.data : clarify("明细仍有其他绑定，已保留原配置。")
    }
    const allowed = dataset.columns.filter(c => c.capabilities?.read !== false)
    const fields = action.fields === "all" ? allowed.map(c => c.name) :
        action.fields ?? previous?.fields ?? allowed.filter(c => c.defaultVisible !== false).map(c => c.name)
    if (fields.length > WORKSPACE_QUERY_FIELD_LIMIT) return clarify("可读字段较多，请选择明细需要展示的字段。")
    if (!fields.length || fields.some(name => !allowed.some(c => c.name === name)) || new Set(fields).size !== fields.length) {
        return clarify("请确认明细要显示的可读字段，或选择全部已授权字段。")
    }
    const query = previous ? { ...previous, fields } : {
        id: "detail_" + randomUUID().replaceAll("-", ""), datasourceId: base.datasourceId, table: base.table, fields,
    }
    const title = action.title ?? prior?.subview?.title ?? owner.title.slice(0, 115) + "明细"
    const subview = { ownerId: owner.id, event: owner.type === "chart" ? "point" : "inspect",
        mode: action.mode ?? prior?.subview?.mode ?? "drawer", title }
    const child = { ...prior, id: prior?.id ?? "rows_" + randomUUID().replaceAll("-", ""),
        type: "table", queryId: query.id, title, subview }
    const parsed = workspaceV2DocumentSchema.safeParse({
        ...original,
        queries: previous ? original.queries.map(q => q.id === query.id ? query : q) : [...original.queries, query],
        components: [...original.components.map(c => {
            if (c.id === child.id) return child
            if (c.id !== owner.id) return c
            if (c.type === "chart" && c.links) {
                const { links: _legacy, ...rest } = c
                return rest
            }
            if ((c.type === "count" || c.type === "metric") && c.kpi?.openPanel) {
                const { openPanel: _legacy, ...kpi } = c.kpi
                return { ...c, kpi: Object.keys(kpi).length ? kpi : undefined }
            }
            return c
        }), ...prior ? [] : [child]],
    })
    if (!parsed.success) return clarify("无法为这个组件单独确定明细范围。请检查分组和查询配置，原有组件已保留。")
    if (isDeepStrictEqual(original, parsed.data)) {
        return { kind: "text" as const, refs: [], text: "该明细已按这个方式配置，无需重复添加。原有列表保持不变。" }
    }
    return parsed.data
}

// Generic proposals cannot bypass the scoped compiler or install legacy cross-block triggers.
export function respectsOwnership(before: WorkspaceDocument | undefined, after: WorkspaceDocument) {
    if (after.version !== 2) return true
    const previous = before?.version === 2 ? before : undefined
    for (const item of after.components) {
        const prior = previous?.components.find(c => c.id === item.id)
        if (containingSubview(after, item) || prior && previous && containingSubview(previous, prior)) {
            if (item.type === "placeholder" || !isDeepStrictEqual(item, prior)) return false
            if (!isDeepStrictEqual(after.queries.find(q => q.id === item.queryId),
                previous?.queries.find(q => q.id === item.queryId))) return false
        }
        if (item.type === "chart" && item.links?.some(id => prior?.type !== "chart" || !prior.links?.includes(id))) return false
        if ((item.type === "count" || item.type === "metric") && item.kpi?.openPanel &&
            (prior?.type !== item.type || prior.kpi?.openPanel !== item.kpi.openPanel)) return false
        if (item.type === "count" && item.filtersFrom && (prior?.type !== "count" ||
            !isDeepStrictEqual(item.filtersFrom, prior.filtersFrom))) return false
        if (item.type === "table" && item.rowsFrom &&
            (!isDeepStrictEqual(item.panel, prior?.type === "table" ? prior.panel : undefined) ||
                !isDeepStrictEqual(item.layout, prior?.type === "table" ? prior.layout : undefined))) return false
        if (item.type === "table" && prior?.type === "table" && item.rowsFrom?.componentId !== prior.rowsFrom?.componentId) return false
    }
    return !previous?.components.some(c => {
        const view = containingSubview(previous, c)
        return view && !after.components.some(item => item.id === c.id) &&
            after.components.some(item => item.id === view.ownerId)
    })
}
