import { subviewOf } from "./workspace-subviews.js"
import type { z } from "zod"
import type { workspaceWidthSchema } from "./schemas/workspace-blocks/layout.js"
import type { WorkspaceDocument } from "./schemas/workspace.js"

export type WorkspaceWidth = z.infer<typeof workspaceWidthSchema>

export const workspaceWidthLabels = {
    full: "整行", half: "二分之一", third: "三分之一", twoThirds: "三分之二", quarter: "四分之一",
} satisfies Record<WorkspaceWidth, string>

type Component = WorkspaceDocument["components"][number]

// Linked details open from a table row and never occupy a cell on the canvas.
export function occupiesCell(component: Component) {
    return !subviewOf(component) && !("rowsFrom" in component && component.rowsFrom) && !("rowFrom" in component && component.rowFrom)
}

export function orderVisibleComponents<T extends Component>(components: T[], ordered: T[]) {
    let index = 0
    return components.map((component) => occupiesCell(component) ? ordered[index++]! : component)
}

export function setComponentWidth(item: Component, width: WorkspaceWidth | "auto") {
    if (width !== "auto") item.layout = { ...item.layout, width }
    else if (item.layout?.hidden) item.layout = { hidden: true }
    else delete item.layout
}

export function describeLayoutChange(before: Component, after: Component) {
    const changes: string[] = []
    if (before.layout?.hidden !== after.layout?.hidden) changes.push(after.layout?.hidden ? "隐藏组件" : "显示组件")
    const prior = "layout" in before ? before.layout?.width : undefined
    const next = "layout" in after ? after.layout?.width : undefined
    if (next !== prior) changes.push(next ? "宽度改为" + workspaceWidthLabels[next] : "恢复自动宽度")
    return changes.join("，") || undefined
}

function panelOf(item: Component) {
    return "panel" in item ? item.panel : undefined
}

// A panel takes one position on the canvas, and a tab takes one position in that panel.
export function panelOrder<T extends Component>(items: T[]) {
    const groups = new Map<string, Map<string, T[]>>()
    for (const item of items) {
        const panel = panelOf(item)
        const scope = panel ? "panel:" + panel.id : "cell:" + item.id
        const tabs = groups.get(scope) ?? new Map<string, T[]>()
        const tab = panel?.tab ?? ""
        const rows = tabs.get(tab) ?? []
        rows.push(item)
        tabs.set(tab, rows)
        groups.set(scope, tabs)
    }
    return [...groups.values()].flatMap(tabs => [...tabs.values()].flat())
}

// At a tab or panel boundary, move the whole group. Within a tab move only one cell.
export function moveCell<T extends Component>(rows: T[], index: number, to: number) {
    const row = rows[index]
    const neighbor = rows[to]
    if (!row || !neighbor || Math.abs(index - to) !== 1) return rows
    const first = panelOf(row)
    const second = panelOf(neighbor)
    const sameGroup = first && first.id === second?.id
    const group = (item: T) => {
        const panel = panelOf(item)
        if (!panel || sameGroup && first.tab === second?.tab) return "cell:" + item.id
        return JSON.stringify([panel.id, sameGroup && panel.tab])
    }
    const moving = rows.filter(item => group(item) === group(row))
    const other = rows.filter(item => group(item) === group(neighbor))
    const start = Math.min(rows.indexOf(moving[0]!), rows.indexOf(other[0]!))
    const next = rows.slice()
    next.splice(start, moving.length + other.length, ...(index < to ? [...other, ...moving] : [...moving, ...other]))
    return next
}
