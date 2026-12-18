import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { panelOrder, occupiesCell, type WorkspaceWidth } from "@shared/workspace-layout"

type Component = WorkspaceDocument["components"][number]

const widths = {
    full: "col-span-full",
    half: "col-span-full @min-[560px]/blocks:col-span-6",
    third: "col-span-full @min-[720px]/blocks:col-span-4",
    twoThirds: "col-span-full @min-[720px]/blocks:col-span-8",
    quarter: "col-span-full @min-[560px]/blocks:col-span-6 @min-[960px]/blocks:col-span-3",
} satisfies Record<WorkspaceWidth, string>

function canShareRow(component?: Component) {
    if (component?.type !== "metric" && component?.type !== "count") return false
    const width = "layout" in component ? component.layout?.width : undefined
    return !width || width === "half"
}

export function workspaceCells(document: WorkspaceDocument) {
    const components = panelOrder(document.components.filter(item => !item.layout?.hidden && occupiesCell(item)))
    const scope = (item: Component) => "panel" in item && item.panel ? JSON.stringify([item.panel.id, item.panel.tab]) : ""
    return components.map((component, index) => {
        const neighbor = (item?: Component) => item && scope(item) === scope(component) && canShareRow(item)
        const explicit = "layout" in component && component.layout?.width
        const paired = canShareRow(component) &&
            (neighbor(components[index - 1]) || neighbor(components[index + 1]))
        const width = explicit || (paired ? "half" : "full")
        const card = component.type === "metric" || component.type === "count"
        return { component, span: card ? `${widths[width]} wrap-anywhere` : widths[width] }
    })
}
