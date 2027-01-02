import { containingSubview, ownedTable, subviewOf } from "./workspace-subviews.js"
import type { RecentEdits } from "./schemas/assistant-turn.js"
import type { WorkspaceDocument } from "./schemas/workspace.js"
import { layoutPaths } from "./layout-changes.js"
import { componentOrder, layoutRoot } from "./workspace-layout.js"

type Saved = { id: string; revision: number; document: WorkspaceDocument }
type Turn = RecentEdits["turns"][number]

// Reopening an unchanged view refocuses it without fabricating a saved revision.
export function refocusSubview(saved: Saved, ownerId: string, previous?: RecentEdits): RecentEdits | undefined {
    const child = ownedTable(saved.document, ownerId)
    if (!child) return
    const entry = { id: ownerId, subviewId: child.id, change: "updated" as const }
    const past = previous?.workspaceId === saved.id && previous.revision === saved.revision ? previous.turns.slice(0, 2) : []
    return { workspaceId: saved.id, revision: saved.revision, turns: [[entry], ...past] }
}

// Derive references only from the acknowledged document. Never cache row data, filter values or draft instructions here.
export function recordEdit(before: WorkspaceDocument, saved: Saved, previous?: RecentEdits): RecentEdits {
    const old = new Map(before.components.map((item) => [item.id, item]))
    const queries = new Map(before.queries.map((query) => [query.id, query]))
    const changedQueries = new Set(saved.document.queries.filter((query) =>
        JSON.stringify(queries.get(query.id)) !== JSON.stringify(query)).map((query) => query.id))
    const current = saved.document.components
    const visible = new Set(current.map((item) => item.id))
    const priorOrder = componentOrder(layoutRoot(before)).filter(id => visible.has(id))
    const order = componentOrder(layoutRoot(saved.document)).filter(id => old.has(id))
    const priorPaths = layoutPaths(before)
    const currentPaths = layoutPaths(saved.document)
    // Moving one chart to the front also shifts every preceding card. Only the chart was targeted.
    const shifted = order.filter((id, index) => priorOrder[index] !== id)
    const candidates = shifted.filter((id) => {
        const rest = priorOrder.filter((key) => key !== id)
        return order.filter((key) => key !== id).every((key, index) => rest[index] === key)
    })
    const moved = new Set(candidates.length === 1 ? candidates : shifted)
    const changed: Turn = []
    for (const item of current) {
        const prior = old.get(item.id)
        if (!prior) changed.push({ id: item.id, change: "added" })
        else if ((item.type !== "placeholder" && changedQueries.has(item.queryId)) || JSON.stringify(prior) !== JSON.stringify(item)) {
            changed.push({ id: item.id, change: "updated" })
        }
        else if (moved.has(item.id)) changed.push({ id: item.id, change: "moved" })
        else {
            const withoutIndex = (path: ReturnType<typeof priorPaths.get>) => JSON.stringify(path, (key, value) => key === "index" ? undefined : value)
            if (withoutIndex(priorPaths.get(item.id)) !== withoutIndex(currentPaths.get(item.id))) changed.push({ id: item.id, change: "updated" })
        }
    }
    const targets = new Map<string, Turn[number]>()
    for (const entry of changed) {
        const child = current.find(item => item.id === entry.id)
        const view = child && containingSubview(saved.document, child)
        if (!view) {
            if (!targets.has(entry.id)) targets.set(entry.id, entry)
        } else {
            const table = ownedTable(saved.document, view.ownerId)
            const subviewId = table && (child?.id === table.id || child?.type === "detail" &&
                "rowFrom" in child && child.rowFrom?.componentId === table.id) ? table.id : undefined
            targets.set(view.ownerId, { id: view.ownerId, change: "updated", ...(subviewId && { subviewId }) })
        }
    }
    const context = previous?.workspaceId === saved.id && previous.revision + 1 === saved.revision
        ? previous.turns.slice(0, 2).map((turn) => turn.filter((entry) => visible.has(entry.id) &&
            (!entry.subviewId || subviewOf(current.find(item => item.id === entry.subviewId))?.ownerId === entry.id))) : []
    return { workspaceId: saved.id, revision: saved.revision, turns: [[...targets.values()], ...context] }
}

// The client history is an untrusted hint, never a source of types, titles, identifiers or grants.
export function visibleEdits(editor: { workspaceId: string; revision: number; recent?: RecentEdits }, current: WorkspaceDocument) {
    const { recent } = editor
    if (!recent || recent.workspaceId !== editor.workspaceId || recent.revision !== editor.revision) return
    const visible = new Set(current.components.filter(item => !containingSubview(current, item)).map(item => item.id))
    if (recent.turns.some((turn) => new Set(turn.map((item) => item.id)).size !== turn.length ||
        turn.some(({ id, subviewId, change }) => {
            if (!visible.has(id)) return true
            if (!subviewId) return false
            return change !== "updated" || ownedTable(current, id)?.id !== subviewId
        }))) return
    // Only an owner-relative path crosses the model boundary, never an editable private ID.
    return recent.turns.map(turn => turn.map(({ id, change, subviewId }) =>
        ({ id, change, ...(subviewId && { part: "subview" as const }) })))
}
