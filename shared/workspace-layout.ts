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
    return !("rowFrom" in component && component.rowFrom)
}

export function orderVisibleComponents<T extends Component>(components: T[], ordered: T[]) {
    let index = 0
    return components.map((component) => occupiesCell(component) ? ordered[index++]! : component)
}

export function describeWidthChange(before: Component, after: Component) {
    const prior = "layout" in before ? before.layout?.width : undefined
    const next = "layout" in after ? after.layout?.width : undefined
    if (next !== prior) return next ? "宽度改为" + workspaceWidthLabels[next] : "恢复自动宽度"
}
