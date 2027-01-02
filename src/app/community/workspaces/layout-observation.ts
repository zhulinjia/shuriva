import type { AssistantTurn } from "@shared/schemas/assistant-turn"

// Take a single snapshot on submission. No text, business-content dimensions,
// screenshots, scroll ranges or observers are sent to the assistant.
export function observeCanvas(editor?: AssistantTurn["editor"]): AssistantTurn["canvas"] {
    if (typeof document === "undefined" || editor?.targetComponentId) return
    const canvas = document.querySelector<HTMLElement>(".workspace-split-canvas")
    if (!editor) {
        const stage = document.querySelector<HTMLElement>("main")
        if (stage?.clientWidth && stage.clientHeight) {
            return { width: stage.clientWidth, height: stage.clientHeight, assistantExpanded: false }
        }
        return
    }
    if (!canvas?.clientWidth || !canvas.clientHeight) return
    const grids = [...canvas.querySelectorAll<HTMLElement>("[data-workspace-grid-scope]")]
    const containers = grids.flatMap(grid => {
        const id = grid.dataset.workspaceGridScope
        if (!id || !grid.clientWidth) return []
        const rows = [...grid.querySelectorAll(":scope > [data-layout-row]")].flatMap(row => {
            const ids = [...row.querySelectorAll<HTMLElement>(":scope > [data-layout-node]")]
                .flatMap(cell => cell.dataset.layoutNode ? [cell.dataset.layoutNode] : [])
            return ids.length ? [ids] : []
        })
        return rows.length ? [{ id, width: grid.clientWidth, rows }] : []
    })
    return {
        width: grids[0]?.clientWidth || canvas.clientWidth,
        height: canvas.clientHeight,
        assistantExpanded: !!document.querySelector(".workspace-split-sidebar:not([hidden])"),
        localRevision: editor.localRevision,
        containers,
    }
}
