import type { WorkspaceDocument } from "./schemas/workspace.js"
import type { Subview } from "./schemas/workspace-blocks/layout.js"

type Component = WorkspaceDocument["components"][number]
type Scope = Pick<WorkspaceDocument, "queries" | "components" | "actions">

export function subviewOf(component?: Component): Subview | undefined {
    return component && "subview" in component ? component.subview : undefined
}

export function containingSubview(document: Pick<WorkspaceDocument, "components">, component: Component) {
    if (component.type === "detail" && "rowFrom" in component && component.rowFrom) {
        return subviewOf(document.components.find(item => item.id === component.rowFrom?.componentId))
    }
    return subviewOf(component)
}

export type LayoutMember = {
    id: string
    rowFrom?: { componentId: string }
    rowsFrom?: { componentId: string }
    subview?: { ownerId: string }
}

export function blockOwner(component: LayoutMember) {
    return component.rowFrom?.componentId ?? component.rowsFrom?.componentId ?? component.subview?.ownerId
}

export function ownedBlocks<T extends Component>(document: { components: readonly T[] }, ownerId: string) {
    return document.components.filter(item => subviewOf(item)?.ownerId === ownerId)
}

export function ownedTable<T extends Component>(document: { components: readonly T[] }, ownerId: string) {
    const tables = ownedBlocks(document, ownerId).filter((c): c is Extract<T, { type: "table" }> => c.type === "table")
    return tables.length === 1 ? tables[0] : undefined
}

export function canInspect(item: Component, document: Scope) {
    if (item.type !== "chart" && item.type !== "count" && item.type !== "metric" || blockOwner(item)) return false
    const base = document.queries.find(q => q.id === item.queryId)
    if (!base) return false
    if (item.type === "chart") return base.annotations?.dimensions?.length === 1 && base.annotations?.dimensions[0] === item.xField &&
        !("splitBy" in item && item.splitBy)
    return true
}

// Private tables may themselves own a row detail. Neither can outlive the entry point.
export function withOwnedViews(document: Pick<WorkspaceDocument, "components">, removed: Set<string>) {
    const ids = new Set(removed)
    for (const item of document.components) {
        const view = subviewOf(item)
        if (view && removed.has(view.ownerId)) ids.add(item.id)
    }
    for (const item of document.components) {
        if (item.type === "detail" && "rowFrom" in item && item.rowFrom &&
            ids.has(item.rowFrom.componentId) && !removed.has(item.rowFrom.componentId)) ids.add(item.id)
    }
    return ids
}

// A private view is part of its owner. A public grid cell cannot be its query or action target.
export function subviewIssue(document: Scope, id: string) {
    const child = document.components.find(c => c.id === id)
    if (!child || child.type === "placeholder" || !child.subview) return
    const { ownerId, event, mode, title } = child.subview
    const owner = document.components.find(item => item.id === ownerId)
    if (!owner || owner.type === "placeholder" || blockOwner(owner) ||
        (event === "point" ? owner.type !== "chart" : owner.type !== "metric" && owner.type !== "count")) return "子视图的归属组件或触发方式无效。"
    const group = ownedBlocks(document, ownerId)
    if (group.length > 6 || group.some(c => {
        const spec = subviewOf(c)!
        return spec.title !== title || spec.mode !== mode || spec.event !== event
    })) return "同一入口最多包含六个子组件，标题和打开方式必须一致。"
    const base = document.queries.find(q => q.id === owner.queryId)
    const query = document.queries.find(q => q.id === child.queryId)
    if (!base || !query || query.datasourceId !== base.datasourceId || query.table !== base.table ||
        document.components.some(c => c.type !== "placeholder" && c.id !== child.id && c.queryId === child.queryId &&
            !(c.type === "detail" && c.rowFrom?.componentId === child.id))) return "子视图需要同源同表的独立查询。"
    if (base.api?.revision !== query.api?.revision || base.api && (child.type !== "table" || query.timeAxis)) {
        return "接口快照的子视图只支持同一接口、同一修订的明细表格。"
    }
    if (owner.type === "chart" && (base.annotations?.dimensions?.length !== 1 || base.annotations?.dimensions[0] !== owner.xField ||
        owner.splitBy)) return "只有单一分组的图表可打开分组明细。"
    if (document.components.some(c => c.type === "detail" && c.rowFrom?.componentId === id &&
        (event === "inspect" || c.queryId !== child.queryId || c.transforms?.length))) return "行详情需要沿用分组明细的原查询。"
    if (child.pageFilters || child.type === "table" && (child.form || child.rowsFrom) ||
        child.type === "detail" && child.rowFrom ||
        "transforms" in child && child.transforms?.length ||
        document.actions?.some(a => a.trigger.componentId === id) ||
        document.components.some(c => c.type === "table" && c.rowsFrom?.componentId === id)) {
        return "子视图不能控制其他业务块、绑定写入或接收外部联动。"
    }
}
