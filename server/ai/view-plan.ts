import { randomUUID } from "node:crypto"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { chartTypeNames } from "../../shared/schemas/workspace-blocks/chart.js"
import { occupiesCell } from "../../shared/workspace-layout.js"
import type { StructureOperation } from "../workspaces/editing/schemas/operations.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import { sameChartData } from "./chart-config.js"

type Document = Extract<WorkspaceDocument, { version: 2 }>
type Chart = Extract<Document["components"][number], { type: "chart" }>

function clarify() {
    return { kind: "question" as const, text: "要基于哪张现有图表调整？请说明图表名称和希望保留的展示方式。", options: [] }
}

function viewTitle(chart: Chart, label: string) {
    const suffix = "（" + label + "）"
    return chart.title.slice(0, 120 - suffix.length) + suffix
}

/** Compile display-only plans from authorized components. The normal proposal path still checks every binding. */
export function compileViewPlan(current: Document, { actions }: EditPlan) {
    const cells = current.components.filter(occupiesCell)
    const charts = cells.filter((item): item is Chart => item.type === "chart")
    const removed = new Set(actions.flatMap((a) => a.kind === "remove" ? [a.targetId] : []))
    if (actions.some((a) => a.kind !== "remove" && "targetId" in a && a.targetId && removed.has(a.targetId))) {
        return { kind: "question" as const, text: "同一个组件同时被指定为保留和删除。请确认是否保留原组件。", options: [] }
    }
    if (actions.some((action) => "targetId" in action && action.targetId && !current.components.some((item) => item.id === action.targetId))) {
        return { kind: "question" as const, text: "找不到要调整的组件。请说明当前工作台中的组件名称。", options: [] }
    }
    const positions = actions.flatMap((a) => a.kind === "move" ? [a.targetId] : a.kind === "layout" ? a.targetIds ?? [] : [])
    if (positions.some((id) => !cells.some((item) => item.id === id))) {
        return { kind: "question" as const, text: "只能调整独立显示的组件。请指定画布上的组件名称。", options: [] }
    }
    const operations: StructureOperation[] = []
    for (const action of actions) {
        if (action.kind !== "addView" && action.kind !== "changeView" && action.kind !== "copy") return
        const source = charts.find((item) => item.id === action.targetId)
        if (!source) return action.kind === "copy" ? undefined : clarify()
        const chartType = action.kind === "copy" ? source.chartType : action.chartType
        const title = action.kind === "copy" ? undefined : action.title
        if (action.kind === "changeView") {
            if (source.chartType !== chartType || (title && title !== source.title)) {
                operations.push({ type: "component.update", componentId: source.id, changes: { chartType, ...(title && { title }) } })
            }
            continue
        }
        if (action.kind === "addView" && charts.some((chart) => sameChartData(source, chart) && chart.chartType === chartType)) continue
        const label = action.kind === "copy" ? "副本" : chartTypeNames[chartType]
        const component: Chart = { ...source, id: "view-" + randomUUID(), chartType, title: title ?? viewTitle(source, label) }
        delete component.links
        const position = action.kind === "copy" ? "after" : action.position
        const beforeId = position === "end" ? undefined : position === "start" ? cells[0]?.id
            : position === "before" ? source.id : cells[cells.indexOf(source) + 1]?.id
        operations.push({ type: "component.add", component, ...(beforeId && { beforeId }) })
        charts.push(component)
    }
    if (!operations.length) return { kind: "text" as const, refs: [], text: "当前工作台已包含所需图表，未重复添加或保存。" }
    return { kind: "call" as const, tool: "propose_workspace", args: { mode: "operations", presentation: "live", candidate: { operations } } }
}
