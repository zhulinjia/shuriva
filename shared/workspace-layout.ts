import { blockOwner, type LayoutMember } from "./workspace-subviews.js"
import type { LayoutContainer, LayoutNode, LayoutOperation, LayoutPanel } from "./schemas/workspace-blocks/layout.js"
import type { LayoutConstraint, WorkspaceDocument } from "./schemas/workspace.js"

type Component = WorkspaceDocument["components"][number]
type Tree = Pick<WorkspaceDocument, "components" | "layout">
type Parent = LayoutContainer | LayoutPanel

export function occupiesCell(component: LayoutMember) {
    return !blockOwner(component)
}

export function nodeId(node: LayoutNode) {
    return node.type === "component" ? node.componentId : node.id
}

export function layoutRoot(document: Tree): LayoutContainer {
    if (document.layout) return document.layout
    const ids = new Set(document.components.map(c => c.id))
    let id = "root"
    for (let index = 1; ids.has(id); index++) id = "root-" + index
    return { type: "container", id, direction: "vertical",
        children: document.components.filter(occupiesCell).map(c => ({ type: "component", componentId: c.id })) }
}

export function layoutNodes(root: LayoutNode): LayoutNode[] {
    return root.type === "component" ? [root] : [root, ...root.children.flatMap(layoutNodes)]
}

export function componentOrder(root: LayoutNode): string[] {
    return layoutNodes(root).flatMap(node => node.type === "component" ? [node.componentId] : [])
}

export function visibleNode(node: LayoutNode, hidden: ReadonlySet<string>) {
    return !hidden.size || componentOrder(node).some(id => !hidden.has(id))
}

export function findNode(root: LayoutNode, id: string) {
    return layoutNodes(root).find(node => nodeId(node) === id)
}

export function findParent(root: LayoutNode, id: string) {
    return layoutNodes(root).find((node): node is Parent =>
        node.type !== "component" && node.children.some(child => nodeId(child) === id))
}

type Location = NonNullable<LayoutConstraint["relatedPath"]>
export type LayoutDiagnosis = { path: Location; message: string; layout: LayoutConstraint }

export function layoutDiagnosis(document: { layout?: LayoutContainer; components: readonly LayoutMember[] }): LayoutDiagnosis | undefined {
    if (document.layout) return diagnoseTree(document.layout, document.components, true)
}

function diagnoseTree(root: LayoutNode, members: readonly LayoutMember[], whole: boolean): LayoutDiagnosis | undefined {
    const components = new Map(members.map((item, index) => [item.id, index]))
    const expected = new Set(members.filter(occupiesCell).map(item => item.id))
    const placed = new Map<string, Location>()
    const ids = new Map<string, Location>()
    function visit(node: LayoutNode, path: Location): LayoutDiagnosis | undefined {
        if (node.type === "component") {
            const reference: Location = [...path, "componentId"]
            const componentIndex = components.get(node.componentId)
            if (componentIndex === undefined) return { path: reference, layout: { kind: "unknown" },
                message: "该位置引用了不存在的组件，请引用本工作台的独立画布组件。" }
            if (!expected.has(node.componentId)) return { path: reference, message: "关联子表、行详情或私有子视图不能作为独立画布组件放置。",
                layout: { kind: "non_independent", componentIndex, relatedPath: ["components", componentIndex, "id"] } }
            const prior = placed.get(node.componentId)
            if (prior) return { path: reference, message: "同一独立画布组件只能放置一次。",
                layout: { kind: "duplicate", componentIndex, relatedPath: prior } }
            placed.set(node.componentId, reference)
            return
        }
        const componentIndex = components.get(node.id)
        const prior = ids.get(node.id)
        if (prior || componentIndex !== undefined) return { path: [...path, "id"], message: "容器、面板和组件标识必须唯一。",
            layout: { kind: "id_conflict", ...(componentIndex === undefined ? { relatedPath: prior }
                : { componentIndex, relatedPath: ["components", componentIndex, "id"] }) } }
        ids.set(node.id, [...path, "id"])
        const children: Location = [...path, "children"]
        if ((!whole || node !== root) && !node.children.length) return { path: children, layout: { kind: "empty" },
            message: "布局不能包含空分组或空容器。" }
        if (node.type === "container" && node.filtersBeforeId !== undefined &&
            (!whole || node !== root || node.filtersBeforeId !== null && !node.children.some(child => nodeId(child) === node.filtersBeforeId))) {
            return { path: [...path, "filtersBeforeId"], layout: { kind: "filter_anchor", relatedPath: ["layout", "children"] },
                message: "页面筛选须锚定根容器的直接子项，或使用 null 放在末尾。" }
        }
        const tabs = new Map<string, number>()
        let previous: string | undefined
        for (const [index, { tab }] of node.children.entries()) {
            if (tab === undefined && node.children[0]?.tab === undefined) continue
            if (!tab || node.type !== "panel" || !node.children[0]?.tab) return {
                path: [...children, index, "tab"], message: "仅面板的直接子项可以设置标签页，同组须全部指定或全部省略。",
                layout: { kind: "tab_group", ...(node.type === "panel" && { relatedPath: [...children, 0, "tab"] }) } }
            const first = tabs.get(tab)
            if (tab !== previous && first !== undefined) return { path: [...children, index, "tab"],
                message: "同一标签页的节点须连续排列。", layout: { kind: "tab_order", relatedPath: [...children, first, "tab"] } }
            if (first === undefined) tabs.set(tab, index)
            previous = tab
        }
        for (const [index, child] of node.children.entries()) {
            const issue = visit(child, [...children, index])
            if (issue) return issue
        }
    }
    if (whole && root.tab !== undefined) return { path: ["layout", "tab"], layout: { kind: "root_tab" }, message: "根容器不能属于标签页。" }
    const issue = visit(root, ["layout"])
    // An early leaf error can also displace an expected component. Count the
    // whole tree before identifying omissions, not just the prefix we checked.
    if (issue && !["duplicate", "unknown", "non_independent"].includes(issue.layout.kind)) return issue
    const present = issue ? new Set(componentOrder(root)) : placed
    const missingComponentIndices = [...expected].filter(id => !present.has(id)).map(id => components.get(id)!)
    if (!missingComponentIndices.length) return issue
    if (issue) return { ...issue, layout: { ...issue.layout, missingComponentIndices } }
    return { path: root.type === "component" ? ["layout"] : ["layout", "children"], layout: { kind: "missing", missingComponentIndices },
        message: "布局须包含全部独立画布组件，隐藏项保留位置。" }
}

export function layoutIssue(document: Tree) {
    return layoutDiagnosis(document)?.message
}

// Only these operation-owned paths and fixed explanations can be used for
// correction. An unexpected exception must never become model feedback.
export class LayoutOperationError extends Error {
    readonly path: (string | number)[]
    readonly layout?: LayoutConstraint

    constructor(message: string, path: (string | number)[], layout?: LayoutConstraint) {
        super(message)
        this.path = path
        this.layout = layout
    }
}

function insert(parent: Parent, child: LayoutNode, beforeId?: string) {
    const index = beforeId === undefined ? parent.children.length : parent.children.findIndex(item => nodeId(item) === beforeId)
    if (index < 0) throw new LayoutOperationError("请使用目标容器内的有效位置。", ["beforeId"])
    parent.children.splice(index, 0, child)
}

// Only structural removals may prune now-empty branches. A submitted replacement
// must already be complete and cannot rely on this to drop unknown references.
function prune(root: LayoutContainer, anchor: string | undefined, keep?: Set<string>) {
    function retained(node: LayoutNode): boolean {
        if (node.type === "component") return !keep || keep.delete(node.componentId)
        node.children = node.children.filter(retained)
        return node.children.length > 0
    }
    retained(root)
    if (anchor && !root.children.some(child => nodeId(child) === anchor)) delete root.filtersBeforeId
}

export function applyLayout(source: LayoutContainer, op: LayoutOperation): LayoutContainer {
    const root = structuredClone(source)
    const target = findNode(root, op.nodeId)
    if (!target) throw new LayoutOperationError("找不到指定的布局节点，请重新核对当前布局。", ["nodeId"])
    if (op.type === "layout.patch") {
        for (const [key, value] of Object.entries(op.changes)) {
            if (target.type !== "container" && ["direction", "gap", "align", "wrap", "filtersBeforeId"].includes(key)) {
                throw new LayoutOperationError("该属性仅适用于排列容器。", ["changes", key])
            }
            if (value === null && key !== "filtersBeforeId") Reflect.deleteProperty(target, key)
            else Reflect.set(target, key, value)
        }
        return root
    }
    const parent = findParent(root, op.nodeId)
    if (op.type === "layout.replace") {
        const next = structuredClone(op.layout)
        const ids = componentOrder(target).sort()
        const updated = componentOrder(next).sort()
        if (ids.length !== updated.length || ids.some((id, i) => id !== updated[i])) {
            const issue = diagnoseTree(next, ids.map(id => ({ id })), !parent)
            const relatedPath = issue?.layout.relatedPath
            const layout = issue && { kind: issue.layout.kind,
                ...(relatedPath?.[0] === "layout" && issue.layout.kind !== "filter_anchor" && { relatedPath }) }
            throw new LayoutOperationError("重排时须保留原区域内的组件，跨区域请移动，增删请使用组件操作。",
                issue?.path ?? ["layout"], layout)
        }
        if (parent) parent.children.splice(parent.children.indexOf(target), 1, next)
        else if (next.type === "container") return next
        else throw new LayoutOperationError("根布局必须是排列容器。", ["layout", "type"])
        return root
    }
    const destination = findNode(root, op.parentId)
    if (!parent) throw new LayoutOperationError("不能移动根容器。", ["nodeId"])
    if (!destination || destination.type === "component" || findNode(target, op.parentId)) {
        throw new LayoutOperationError("不能将节点移入自身、后代或无效容器。", ["parentId"])
    }
    parent.children.splice(parent.children.indexOf(target), 1)
    if (op.tab !== undefined) target.tab = op.tab
    else if (parent !== destination) delete target.tab
    insert(destination, target, op.beforeId)
    prune(root, filterAnchor(source))
    return root
}

export function insertLayout(document: WorkspaceDocument, componentId: string, beforeId?: string) {
    const root = document.layout
    if (!root) return
    const parent = beforeId ? findParent(root, beforeId) : root
    if (!parent) throw new Error("新增位置不在当前布局中。")
    const tab = beforeId && findNode(parent, beforeId)?.tab
    insert(parent, { type: "component", componentId, ...(tab && { tab }) }, beforeId)
}

function filterAnchor(root: LayoutContainer) {
    return root.children.some(child => nodeId(child) === root.filtersBeforeId) ? root.filtersBeforeId ?? undefined : undefined
}

export function syncLayout(document: WorkspaceDocument) {
    if (!document.layout) return
    const missing = new Set(document.components.filter(occupiesCell).map(item => item.id))
    prune(document.layout, filterAnchor(document.layout), missing)
    for (const componentId of missing) insertLayout(document, componentId)
}

export function describeLayoutChange(before: Component, after: Component) {
    if (before.layout?.hidden !== after.layout?.hidden) return after.layout?.hidden ? "隐藏组件" : "显示组件"
}

export function placeAfter(document: WorkspaceDocument, targetId: string, componentId: string) {
    if (!document.layout) return
    const parent = findParent(document.layout, targetId)
    if (!parent) return
    const index = parent.children.findIndex(child => nodeId(child) === targetId)
    const source = parent.children[index]
    if (source?.type === "component") parent.children.splice(index + 1, 0, { ...source, componentId })
}

// Redaction must not collapse two tabs into one or split a formerly contiguous tab.
export function projectTabs(original: LayoutContainer, projected: LayoutContainer, label: (value: string) => string) {
    const source = new Map(layoutNodes(original).map(node => [nodeId(node), node]))
    for (const panel of layoutNodes(projected)) {
        if (panel.type !== "panel") continue
        const mapped = new Map<string, string>()
        const used = new Set<string>()
        for (const item of panel.children) {
            const prior = source.get(nodeId(item))?.tab
            if (!prior) continue
            let name = mapped.get(prior)
            if (!name) {
                const safe = label(prior)
                name = safe
                for (let i = 2; used.has(name); i++) name = safe.slice(0, 110) + " " + i
                mapped.set(prior, name)
                used.add(name)
            }
            item.tab = name
        }
    }
}
