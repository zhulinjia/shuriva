import { unchanged } from "./unchanged.js"
import { chartModelNames } from "./chart-series.js"
import { randomUUID } from "node:crypto"
import type { WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import { chartTypeNames } from "../../../shared/schemas/workspace-blocks/chart.js"
import { findParent, layoutRoot, nodeId, occupiesCell } from "../../../shared/workspace-layout.js"
import type { LayoutContainer } from "../../../shared/schemas/workspace-blocks/layout.js"
import type { StructureOperation } from "./schemas/operations.js"
import type { ConcreteEdits } from "./schemas/edit-commands.js"

type Chart = Extract<WorkspaceDocument["components"][number], { type: "chart" }>

function clarify() {
    return { kind: "question" as const, text: "要基于哪张现有图表调整？请说明图表名称和希望保留的展示方式。", options: [] }
}

function viewTitle(chart: Chart, label: string) {
    const suffix = "（" + label + "）"
    return chart.title.slice(0, 120 - suffix.length) + suffix
}

// A relative anchor belongs to its actual parent, even when it is the last
// child. Looking up the next leaf in a flattened list would cross containers.
export function placementAt(root: LayoutContainer, position: "start" | "end" | "before" | "after", anchorId?: string, moving?: string) {
    const relative = position === "before" || position === "after"
    const parent = relative && anchorId ? findParent(root, anchorId) : root
    if (!parent || relative !== !!anchorId || moving && moving === anchorId) return
    const cells = parent.children.filter(item => nodeId(item) !== moving)
    const anchor = cells.findIndex(c => nodeId(c) === anchorId)
    const tab = cells[anchor]?.tab
    const before = position === "start" ? cells[0] : position === "end" ? undefined
        : cells[anchor + (position === "after" ? 1 : 0)]
    return { parentId: parent.id, ...(before && { beforeId: nodeId(before) }), ...(tab && { tab }) }
}

/** Compile chart copies from authorized components. The normal proposal path still checks every binding. */
export function compileViewPlan(current: WorkspaceDocument, { actions }: ConcreteEdits) {
    const cells = current.components.filter(occupiesCell)
    const charts = cells.filter((item): item is Chart => item.type === "chart")
    const root = layoutRoot(current)
    const operations: (StructureOperation & { deriveFrom: string })[] = []
    for (const action of actions) {
        if (action.kind !== "addView" && action.kind !== "copy") return
        const source = charts.find((item) => item.id === action.targetId)
        if (!source) return action.kind === "copy" ? undefined : clarify()
        const chartType = action.kind === "copy" ? source.chartType : action.chartType
        const title = action.kind === "copy" ? undefined : action.title
        const label = action.kind === "copy" ? "副本" : chartTypeNames[chartType]
        const component: Chart = { ...source, ...chartModelNames(source), id: "view-" + randomUUID(), chartType, title: title ?? viewTitle(source, label) }
        const position = action.kind === "copy" ? "after" : action.position ?? "after"
        const target = placementAt(root, position, position === "before" || position === "after" ? source.id : undefined)
        if (!target) return clarify()
        operations.push({ type: "component.add", component, deriveFrom: source.id, ...(current.layout ? target : target.beforeId && { beforeId: target.beforeId }) })
    }
    if (!operations.length) return unchanged()
    return { kind: "call" as const, tool: "propose_workspace", args: { mode: "operations", presentation: "live", candidate: { operations } } }
}
