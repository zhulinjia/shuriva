import { layoutRoot, layoutNodes, nodeId, findNode, visibleNode, projectTabs } from "../../shared/workspace-layout.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { publicTimeCaptions } from "./time-projection.js"

export function modelLayout(document: WorkspaceDocument) {
    const root = structuredClone(layoutRoot(document))
    for (const item of layoutNodes(root)) {
        if (item.type === "panel") delete item.text
    }
    const projected = publicTimeCaptions(document, root)
    if (projected !== root) projectTabs(root, projected, tab => publicTimeCaptions(document, { tab }).tab)
    return projected
}

// Geometry is advisory and scoped to this request. Rebuild labels, types and
// ordering from the authorized tree, never from client-provided metadata.
export function layoutContext(input: AssistantTurn, document: WorkspaceDocument | undefined, budget: number, restricted: boolean) {
    const measured = input.canvas
    const root = document && modelLayout(document)
    const canvas = measured && !restricted && !input.consultation && (!input.editor ||
        document && measured.localRevision === input.editor.localRevision)
        ? { width: measured.width, height: measured.height, assistantExpanded: measured.assistantExpanded } : undefined
    if (!root || !document) return { canvas }
    const hidden = new Set(document.components.filter(item => item.layout?.hidden).map(item => item.id))
    const rows = canvas && measured?.containers?.flatMap(entry => {
        const parent = findNode(root, entry.id)
        if (parent?.type !== "container") return []
        const active = parent.children.filter(item => visibleNode(item, hidden)).map(nodeId)
        const ordered = entry.rows.flat()
        if (!ordered.length || ordered.length !== active.length || ordered.some((id, i) => id !== active[i])) return []
        return [{ id: parent.id, width: entry.width, rows: entry.rows }]
    })
    const layout = { root, ...(hidden.size && { hidden: [...hidden].filter(id => findNode(root, id)) }) }
    const fits = (item: object) => Buffer.byteLength(JSON.stringify(item)) <= budget
    if (!fits(layout)) return { canvas, layout: { rootId: root.id, complete: false, lookup: "describe_workspace(layoutNodeId)" } }
    return { canvas, layout, ...(rows?.length && fits({ layout, rows }) && { measuredRows: rows }) }
}

// Return an entire subtree when possible. Otherwise page a flat list of immediate
// children with their own lookup IDs, without pretending it is a complete tree.
export function layoutPage(document: WorkspaceDocument, id: string, cursor: number, outputBytes: number) {
    const node = findNode(modelLayout(document), id)
    if (!node) return
    const fits = (data: unknown) => Buffer.byteLength(JSON.stringify({ ok: true, data })) <= outputBytes
    const hidden = new Set(document.components.filter(item => item.layout?.hidden).map(item => item.id))
    const full = { layout: node, complete: true, hidden: layoutNodes(node).map(nodeId).filter(key => hidden.has(key)) }
    if (!cursor && fits(full)) return full
    if (node.type === "component") return
    const { children, ...parent } = node
    const items = children.map(child => {
        if (child.type === "component") return { ...child, ...(hidden.has(child.componentId) && { hidden: true }) }
        const { children: nested, ...summary } = child
        return { ...summary, childCount: nested.length }
    })
    for (let end = items.length; end > cursor; end--) {
        const result = { parent, complete: false, children: items.slice(cursor, end), total: items.length,
            returned: end - cursor, cursor, nextCursor: end < items.length ? end : null }
        if (fits(result)) return result
    }
    return { complete: false, message: "当前布局页不可用，请核对游标或工具输出额度。" }
}
