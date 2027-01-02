import { isDeepStrictEqual as equal } from "node:util"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { ConcreteEdits } from "../workspaces/editing/schemas/edit-commands.js"
import type { WorkspaceOperation } from "../workspaces/editing/schemas/operations.js"
import { matchesTableView } from "./table-chart-view.js"
import { validateRetainedValues } from "./chart-config.js"

// A view may inherit settings omitted from the public projection. Check the
// binding of those values, never the number, type, order or title of outputs.
export function validViewInheritance(before: WorkspaceDocument, result: WorkspaceDocument, plan: ConcreteEdits,
    operations: WorkspaceOperation[]) {
    const added = new Map(operations.flatMap(op => op.type === "component.add" && op.component.type === "chart"
        ? [[op.component.id, op.component] as const] : []))
    if (!added.size) return true
    for (const action of plan.actions) {
        if (action.kind !== "addView" && action.kind !== "copy") continue
        const source = before.components.find(c => c.id === action.targetId)
        if (source?.type !== "table" && source?.type !== "chart") continue
        const query = before.queries.find(q => q.id === source.queryId)
        const fixed = source.period?.range ?? (source.type === "chart" ? source.time?.range : undefined)
        for (const item of result.components) {
            if (item.type !== "chart" || action.outputId && action.outputId !== item.id || before.components.some(c => c.id === item.id)) continue
            const inheritedRange = fixed?.type === "fixed" && equal(fixed, item.period?.range ?? item.time?.range)
            if (source.type === "table") {
                if (inheritedRange && (!query || !equal(query, result.queries.find(q => q.id === query.id)) ||
                    !matchesTableView(source, query, item, before, result))) return false
                continue
            }
            // Multiple charts may share both a query and a threshold. Match
            // the original addition before checking later changes in the batch.
            const input = added.get(item.id)
            if (!input || input.queryId !== source.queryId || input.xField !== source.xField || input.yField !== source.yField) continue
            const inheritedThreshold = (["target", "warning"] as const).some(key =>
                item.analysis?.[key] !== undefined && item.analysis[key] === source.analysis?.[key])
            if (!inheritedRange && !inheritedThreshold) continue
            if (item.queryId !== source.queryId || !equal(query, result.queries.find(q => q.id === source.queryId)) ||
                source.xField !== item.xField || source.yField !== item.yField) return false
            if (inheritedThreshold && validateRetainedValues({ ...result, components: [item] },
                { ...before, components: [{ ...source, id: item.id }] })) return false
        }
    }
    return true
}
