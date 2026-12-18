import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"

// A metric may carry private predicates. Keeping its aggregate alone silently broadens the result.
export function lostMetric(before: WorkspaceDocument | null | undefined, after: WorkspaceDocument) {
    if (!before) return false
    const bound = new Map(before.queries.filter(q => q.metricId).map(q => [q.id, q]))
    if (!bound.size) return false
    const changed = (previous: WorkspaceQuery | undefined, next: WorkspaceQuery | undefined) =>
        !!previous && (previous.metricId !== next?.metricId || previous.datasourceId !== next?.datasourceId)
    if (after.queries.some(q => changed(bound.get(q.id), q))) return true
    const owners = new Map(before.components.flatMap(c => c.type === "placeholder" ? [] : [[c.id, bound.get(c.queryId)] as const]))
    const queries = new Map(after.queries.map(q => [q.id, q]))
    return after.components.some(c => c.type !== "placeholder" && changed(owners.get(c.id), queries.get(c.queryId)))
}

export function assertMetricReferences(before: WorkspaceDocument | undefined, after: WorkspaceDocument) {
    if (lostMetric(before, after)) throw new ServiceError("invalid_input", "原查询和组件须保留同一来源的指标引用，其他口径请另建组件。")
}
