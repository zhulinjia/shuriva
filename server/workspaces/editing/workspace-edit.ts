import { isDeepStrictEqual } from "node:util"
import { WORKSPACE_DOCUMENT_VERSION, type WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import { layoutNodes, layoutRoot, nodeId } from "../../../shared/workspace-layout.js"
import { replayOperations, type EditTarget } from "./operations.js"
import { replayOperationsSchema, workspaceOperationsSchema, type WorkspaceOperation } from "./schemas/operations.js"
import { retainViewConfig } from "./chart-view.js"
import type { ConcreteEdits } from "./schemas/edit-commands.js"

// Only a fully visible first component can redundantly specify placement=start.
// Normalize the parsed copy for both execution and comparison across corrections.
function normalizePlacement(operations: WorkspaceOperation[], visible?: WorkspaceDocument | null) {
    const entry = visible && layoutRoot(visible).children[0]
    if (!entry) return
    const first = nodeId(entry)
    if (operations.some((op) => op.type === "component.add" && op.component.id === first)) return
    for (const op of operations) {
        if (op.type === "component.add" && op.beforeId === first && !op.parentId && !op.tab) delete op.beforeId
    }
}

// Only self-contained additions need an isolated ID namespace. Placement does
// not narrow the set of edits authorized on a fully visible document.
function independentInsertion(operations: WorkspaceOperation[]) {
    const queries = new Set(operations.flatMap(op => op.type === "query.add" ? [op.query.id] : []))
    const components = operations.flatMap(op => op.type === "component.add" ? [op.component] : [])
    if (!components.length) return false
    const added = new Set(components.map(c => c.id))
    added.add(layoutRoot({ components }).id)
    // The isolated replay below still has to resolve every anchor and leaf in
    // this batch. IDs inside a replacement do not authorize existing nodes.
    for (const op of operations) {
        if (op.type === "layout.replace") for (const node of layoutNodes(op.layout)) {
            if (node.type !== "component") added.add(node.id)
        }
    }
    return operations.every(op => op.type === "query.add" ||
        (op.type === "component.add" && queries.has(op.component.queryId)) ||
        ("nodeId" in op && added.has(op.nodeId)))
}

// Matching page filters are references to the visible table. An isolated
// insertion would allocate new IDs for them and silently detach the chart.
function sharesTableFilters(current: WorkspaceDocument, operations: WorkspaceOperation[], plan?: ConcreteEdits) {
    return plan?.actions.some(action => {
        if (action.kind !== "addView" || !action.outputId) return false
        const table = current.components.find(c => c.id === action.targetId)
        const chart = operations.filter(op => op.type === "component.add").find(op => op.component.id === action.outputId)?.component
        return table?.type === "table" && chart?.type === "chart" &&
            (!!table.period || !!table.pageFilters?.length && isDeepStrictEqual(table.pageFilters, chart.pageFilters))
    })
}

function blocked(reason: string) {
    return { issue: { path: ["operations"], reason } }
}

function replay(base: WorkspaceDocument, target: EditTarget, placement?: "start" | "end") {
    const result = replayOperations(base, target.operations, target.placement)
    if ("issue" in result) return result
    return { ...result, target, insertion: placement && { base, placement } }
}

/** The model chooses an operation. Its validated target limits the resulting diff. */
export function reviewWorkspaceEdit(current: WorkspaceDocument | null, output: unknown, restricted = false, plan?: ConcreteEdits, staged = false) {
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
        (op.type === "component.update" && Object.keys(op.changes).every(key => key === "title" || key === "columns")))) {
        return replay(current, target)
    }
    if (restricted && !independentInsertion(operations)) {
        return blocked("本次只能调整已选组件的标题和列设置，或单独添加新内容。")
    }
    if (restricted || (placement && current && independentInsertion(operations) && !sharesTableFilters(current, operations, plan))) {
        // Resolve every reference inside the batch, never against a hidden component.
        const base: WorkspaceDocument = { version: WORKSPACE_DOCUMENT_VERSION, title: "新增内容", description: "", queries: [], components: [] }
        return replay(base, target, placement ?? "end")
    }
    if (!current) return blocked("当前没有可编辑的工作台，请先打开要修改的工作台。")
    return replay(current, { ...target, placement })
}

export function prepareWorkspaceEdit(current: WorkspaceDocument | null, output: unknown, restricted = false, plan?: ConcreteEdits) {
    const result = reviewWorkspaceEdit(current, output, restricted, plan)
    if ("issue" in result || result.unchanged) return
    const { document, target, insertion } = result
    return { document, target, insertion }
}
