import { isDeepStrictEqual } from "node:util"
import { WORKSPACE_DOCUMENT_VERSION, type WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import { occupiesCell } from "../../../shared/workspace-layout.js"
import { replayOperations, type EditTarget } from "./operations.js"
import { replayOperationsSchema, workspaceOperationsSchema, type WorkspaceOperation } from "./schemas/operations.js"
import { retainViewConfig } from "./chart-view.js"
import type { EditPlan } from "./schemas/edit-plan.js"

// Only a fully visible first component can redundantly specify placement=start.
// Normalize the parsed copy for both execution and comparison across corrections.
function normalizePlacement(operations: WorkspaceOperation[], visible?: WorkspaceDocument | null) {
    const first = visible?.components.find(occupiesCell)?.id
    if (!first || operations.some((op) => op.type === "component.add" && op.component.id === first)) return
    for (const op of operations) {
        if (op.type === "component.add" && op.beforeId === first) delete op.beforeId
    }
}

// Placement controls order only. A batch using an already-authorized query
// replays against the visible document. Existing components remain read-only.
function placeSharedViews(current: WorkspaceDocument, operations: WorkspaceOperation[], placement: "start" | "end") {
    const first = current.components.find(occupiesCell)?.id
    const added = new Set<string>()
    for (const op of operations) {
        if (op.type === "query.add") continue
        if (op.type === "layout.update" && added.has(op.componentId)) continue
        if (op.type !== "component.add" || (op.beforeId && !added.has(op.beforeId))) return false
        if (!op.beforeId && first && placement === "start") op.beforeId = first
        added.add(op.component.id)
    }
    return true
}

// Matching page filters are references to the visible table. An isolated
// insertion would allocate new IDs for them and silently detach the chart.
function sharesTableFilters(current: WorkspaceDocument, operations: WorkspaceOperation[], plan?: EditPlan) {
    const action = plan?.actions.length === 1 && plan.actions[0]
    if (!action || action.kind !== "addView") return false
    const table = current.components.find(c => c.id === action.targetId)
    const added = operations.filter(op => op.type === "component.add")
    const chart = added.length === 1 && added[0]?.component
    return table?.type === "table" && chart && chart.type === "chart" &&
        (table.period || !!table.pageFilters?.length && isDeepStrictEqual(table.pageFilters, chart.pageFilters))
}

function blocked(reason: string) {
    return { issue: { path: ["operations"], reason } }
}

function replay(base: WorkspaceDocument, target: EditTarget, placement?: "start" | "end") {
    const result = replayOperations(base, target.operations)
    if ("issue" in result) return result
    return { ...result, target, insertion: placement && { base, placement } }
}

/** The model chooses an operation. Its validated target limits the resulting diff. */
export function reviewWorkspaceEdit(current: WorkspaceDocument | null, output: unknown, restricted = false, plan?: EditPlan, staged = false) {
    if (!current && !restricted) return blocked("当前没有可编辑的工作台，请先打开要修改的工作台。")
    const parsed = (staged ? replayOperationsSchema : workspaceOperationsSchema).safeParse(output)
    if (!parsed.success) return blocked("修改内容不符合编辑要求，请核对操作类型和必填设置。")
    const { operations, placement } = parsed.data
    if (plan && !restricted && current) retainViewConfig(current, operations, plan)
    if (!restricted && placement === "start") normalizePlacement(operations, current)
    const target: EditTarget = { type: "structure", operations }
    // In a partial projection these operations only update local properties.
    // Never resolve references to other queries or components outside it.
    if (restricted && current && !placement && operations.every(op =>
        op.type === "component.rename" || op.type === "table.columns" ||
        (op.type === "component.update" && Object.keys(op.changes).every(key => key === "title" || key === "columns")))) {
        return replay(current, target)
    }
    if (restricted || placement) {
        if (!operations.every((op) => op.type === "query.add" || op.type === "component.add" || op.type === "layout.update")) {
            return blocked(restricted ? "本次只能调整已选组件的标题和列设置，或单独添加新内容。" : "指定新增位置时不能同时修改已有组件。")
        }
        if (!restricted && current && placement) {
            const local = new Set(operations.flatMap((op) => op.type === "query.add" ? [op.query.id] : []))
            if (operations.some((op) => op.type === "component.add" && !local.has(op.component.queryId)) ||
                sharesTableFilters(current, operations, plan)) {
                if (!placeSharedViews(current, operations, placement)) return blocked("指定新增位置时只能调整本次新增组件的布局。")
                return replay(current, target)
            }
        }
        // Resolve every reference inside the batch, never against a hidden component.
        const base: WorkspaceDocument = { version: WORKSPACE_DOCUMENT_VERSION, title: "新增内容", description: "", queries: [], components: [] }
        return replay(base, target, placement ?? "end")
    }
    if (!current) return blocked("当前没有可编辑的工作台，请先打开要修改的工作台。")
    return replay(current, target)
}

export function prepareWorkspaceEdit(current: WorkspaceDocument | null, output: unknown, restricted = false, plan?: EditPlan) {
    const result = reviewWorkspaceEdit(current, output, restricted, plan)
    if ("issue" in result || result.unchanged) return
    const { document, target, insertion } = result
    return { document, target, insertion }
}
