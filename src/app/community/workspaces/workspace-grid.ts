import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { occupiesCell, type WorkspaceWidth } from "@shared/workspace-layout"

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
    const components = document.components.filter(occupiesCell)
    return components.map((component, index) => {
        const explicit = "layout" in component && component.layout?.width
        const paired = document.version === 2 && canShareRow(component) &&
            (canShareRow(components[index - 1]) || canShareRow(components[index + 1]))
        const width = explicit || (paired ? "half" : "full")
        const card = component.type === "metric" || component.type === "count"
        return { component, span: card ? `${widths[width]} wrap-anywhere` : widths[width] }
    })
}
