import type { WorkspaceDocument } from "./schemas/workspace.js"
import type { LayoutNode } from "./schemas/workspace-blocks/layout.js"
import { layoutRoot, nodeId, componentOrder, layoutNodes } from "./workspace-layout.js"

type Tree = Pick<WorkspaceDocument, "layout" | "components">

// Keep sibling content and private panel notes out of per-component facts.
export function layoutPaths(document: Tree) {
    const paths = new Map<string, ReturnType<typeof position>[]>()
    function position(node: LayoutNode, index: number, tab?: number) {
        const { weight, basis, height } = node
        return { id: nodeId(node), index, weight, basis, height, tab,
            ...(node.type === "container" && { direction: node.direction, gap: node.gap, wrap: node.wrap, align: node.align,
                filtersAt: node.filtersBeforeId === null ? node.children.length : node.children.findIndex(c => nodeId(c) === node.filtersBeforeId) }),
            ...(node.type === "panel" && { mode: node.mode }) }
    }
    function visit(node: LayoutNode, index: number, parents: ReturnType<typeof position>[], tab?: number) {
        const path = [...parents, position(node, index, tab)]
        if (node.type === "component") return void paths.set(node.componentId, path)
        let group = 0
        node.children.forEach((item, i) => {
            if (item.tab !== node.children[i - 1]?.tab) group++
            visit(item, i, path, item.tab ? group : undefined)
        })
    }
    visit(layoutRoot(document), 0, [])
    return paths
}

export function layoutChanges(before: Tree, after: Tree) {
    const prior = layoutRoot(before)
    const next = layoutRoot(after)
    if (JSON.stringify(prior) === JSON.stringify(next)) return []
    const changes = new Set<string>()
    const oldIds = componentOrder(prior)
    const newIds = componentOrder(next)
    if (JSON.stringify(oldIds.filter(id => newIds.includes(id))) !== JSON.stringify(newIds.filter(id => oldIds.includes(id)))) {
        changes.add("调整了组件顺序")
    }
    const previous = new Map(layoutNodes(prior).map(node => [nodeId(node), node]))
    for (const node of layoutNodes(next)) {
        const old = previous.get(nodeId(node))
        previous.delete(nodeId(node))
        if (!old && node.type === "component" && !node.tab && !node.weight && !node.height && !node.basis) continue
        if (old?.weight !== node.weight) changes.add(node.weight ? "布局权重改为 " + node.weight : "恢复默认权重")
        if (old?.height !== node.height || old?.basis !== node.basis) changes.add("调整了布局尺寸")
        if (old?.tab !== node.tab || node.type === "panel" && (old?.type !== "panel" ||
            old.mode !== node.mode || old.title !== node.title || old.text !== node.text)) changes.add("调整了分组或标签页")
        if (node.type === "container" && (old?.type !== "container" || node.direction !== old.direction ||
            node.wrap !== old.wrap || node.gap !== old.gap || node.align !== old.align)) changes.add("调整了布局容器与排列方式")
        if (node.type === "container" && (old?.type === "container" ? old.filtersBeforeId : undefined) !== node.filtersBeforeId) {
            changes.add("调整了页面筛选位置")
        }
    }
    if ([...previous.values()].some(item => item.type !== "component")) changes.add("调整了分组或布局容器")
    if (!changes.size && newIds.length === oldIds.length) changes.add("调整了区域布局")
    return [...changes]
}
