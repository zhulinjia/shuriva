import { randomUUID } from "node:crypto"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../../shared/schemas/workspace.js"

// Batch-local names may overlap names the model could not see. Rebind only
// references within the validated addition, never an existing component.
function allocate(existing: { id: string }[], added: { id: string }[]) {
    const used = new Set(existing.map(({ id }) => id))
    const ids = new Map<string, string>()
    for (const { id } of added) {
        const next = used.has(id) ? randomUUID() : id
        used.add(next)
        ids.set(id, next)
    }
    return ids
}

/** Both documents have already passed their own scope checks. Keep the saved
 * graph intact and validate the combined limits and references before delivery. */
export function mergeInsertion(original: WorkspaceDocument | undefined, batch: WorkspaceDocument, placement: "start" | "end") {
    if (original?.version !== 2 || batch.version !== 2 || batch.actions?.length) return
    const queryIds = allocate(original.queries, batch.queries)
    const componentIds = allocate(original.components, batch.components)
    const added = structuredClone(batch)
    for (const query of added.queries) query.id = queryIds.get(query.id)!
    for (const item of added.components) {
        if (item.type === "placeholder" || (item.type === "table" && item.rowsFrom) || (item.type === "detail" && item.rowFrom)) return
        item.id = componentIds.get(item.id)!
        item.queryId = queryIds.get(item.queryId)!
        if (item.type === "count" && item.filtersFrom) item.filtersFrom.tableId = componentIds.get(item.filtersFrom.tableId)!
        if (item.type === "chart" && item.links) item.links = item.links.map((id) => componentIds.get(id)!)
    }
    const merged = workspaceDocumentSchema.safeParse({
        ...original, queries: [...original.queries, ...added.queries],
        components: placement === "start" ? [...added.components, ...original.components] : [...original.components, ...added.components],
    })
    return merged.success ? merged.data : undefined
}
