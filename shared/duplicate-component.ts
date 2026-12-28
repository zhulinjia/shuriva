import { createClientId } from "./client-id.js"
import { blockOwner } from "./workspace-subviews.js"
import type { WorkspaceDocument } from "./schemas/workspace.js"

type Component = WorkspaceDocument["components"][number]

export function descendants(document: WorkspaceDocument, ids: Set<string>) {
    const children = new Map<string, string[]>()
    for (const item of document.components) {
        const parent = blockOwner(item)
        if (parent) children.set(parent, [...children.get(parent) ?? [], item.id])
    }
    for (const id of ids) for (const child of children.get(id) ?? []) ids.add(child)
    return ids
}

function remapReferences(item: Component, ids: Map<string, string>) {
    if (item.type === "placeholder") return
    if (item.subview) item.subview.ownerId = ids.get(item.subview.ownerId) ?? item.subview.ownerId
    const ref = item.type === "table" ? item.rowsFrom : item.type === "detail" ? item.rowFrom : undefined
    if (ref) ref.componentId = ids.get(ref.componentId) ?? ref.componentId
    if ("transforms" in item) delete item.transforms
    if (item.type !== "table") return
    for (const column of item.columns ?? []) {
        if (!column.displayPlan) continue
        delete column.displayPlan.bindingFingerprint
        for (const rule of column.displayPlan.rules) rule.id = createClientId()
    }
}

export function duplicateComponent(document: WorkspaceDocument, target: Component) {
    if (target.type === "detail" && target.rowFrom) throw new Error("每张表只能设置一个选中行详情。请复制所属表格。")
    const branch = descendants(document, new Set([target.id]))
    const ids = new Map([...branch].map(id => [id, createClientId()]))
    const queries = new Map<string, string>()
    const copies = structuredClone(document.components.filter(item => ids.has(item.id)))
    for (const item of copies) {
        if (item.id === target.id) item.title = item.title.slice(0, 117) + " 副本"
        item.id = ids.get(item.id)!
        remapReferences(item, ids)
        if (item.type === "placeholder") continue
        let queryId = queries.get(item.queryId)
        if (!queryId) {
            const query = document.queries.find(q => q.id === item.queryId)
            if (!query) throw new Error("找不到要复制的查询。")
            queryId = createClientId()
            queries.set(item.queryId, queryId)
            document.queries.push({ ...structuredClone(query), id: queryId })
        }
        item.queryId = queryId
    }
    document.components.splice(document.components.indexOf(target) + 1, 0, ...copies)
    return { copies, targetId: ids.get(target.id)! }
}
