import { subviewOf } from "./workspace-subviews.js"
import type { RecentEdits } from "./schemas/assistant-turn.js"
import type { WorkspaceDocument } from "./schemas/workspace.js"
import { occupiesCell } from "./workspace-layout.js"

type Saved = { id: string; revision: number; document: WorkspaceDocument }
type Turn = RecentEdits["turns"][number]

// Derive references only from the acknowledged document. Never cache row data, filter values or draft instructions here.
export function recordEdit(before: WorkspaceDocument, saved: Saved, previous?: RecentEdits): RecentEdits {
    const old = new Map(before.components.map((item) => [item.id, item]))
    const queries = new Map(before.queries.map((query) => [query.id, query]))
    const changedQueries = new Set(saved.document.queries.filter((query) =>
        JSON.stringify(queries.get(query.id)) !== JSON.stringify(query)).map((query) => query.id))
    const current = saved.document.components
    const visible = new Set(current.map((item) => item.id))
    const priorOrder = before.components.filter((item) => visible.has(item.id) && occupiesCell(item)).map((item) => item.id)
    const order = current.filter((item) => old.has(item.id) && occupiesCell(item)).map((item) => item.id)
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
    }
    const targets = new Map<string, Turn[number]>()
    for (const entry of changed) {
        const view = subviewOf(current.find(item => item.id === entry.id))
        if (!view) targets.set(entry.id, entry)
        else targets.set(view.ownerId, { id: view.ownerId, change: "updated" })
    }
    const context = previous?.workspaceId === saved.id && previous.revision + 1 === saved.revision
        ? previous.turns.slice(0, 2).map((turn) => turn.filter((entry) => visible.has(entry.id))) : []
    return { workspaceId: saved.id, revision: saved.revision, turns: [[...targets.values()], ...context] }
}

// The client history is an untrusted hint, never a source of types, titles, identifiers or grants.
export function visibleEdits(editor: { workspaceId: string; revision: number; recent?: RecentEdits }, current: WorkspaceDocument) {
    const { recent } = editor
    if (!recent || recent.workspaceId !== editor.workspaceId || recent.revision !== editor.revision) return
    const visible = new Set(current.components.map((item) => item.id))
    if (recent.turns.some((turn) => new Set(turn.map((item) => item.id)).size !== turn.length ||
        turn.some((item) => !visible.has(item.id)))) return
    return recent.turns
}
