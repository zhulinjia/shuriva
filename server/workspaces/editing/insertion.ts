import { randomUUID } from "node:crypto"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../../shared/schemas/workspace.js"

type Document = Extract<WorkspaceDocument, { version: 2 }>

// Batch-local names may overlap names the model could not see. Rebind only
// references within the validated addition, never an existing component.
function allocate(existing: { id: string }[], added: { id: string }[]) {
    const used = new Set(existing.map(({ id }) => id))
    const ids = new Map<string, string>()
    for (const { id } of added) {
        // Members of one panel or recipients of one page filter share the same new identity.
        if (ids.has(id)) continue
        let next = id
        while (used.has(next)) next = randomUUID()
        used.add(next)
        ids.set(id, next)
    }
    return ids
}

function panels(document: Document) {
    return document.components.flatMap(item => item.type !== "placeholder" && item.panel ? [item.panel] : [])
}

function pageFilters(document: Document) {
    return document.components.flatMap(item => item.type === "placeholder" ? [] : item.pageFilters ?? [])
}

/** Both documents have already passed their own scope checks. Keep the saved
 * graph intact and validate the combined limits and references before delivery. */
export function mergeInsertion(original: WorkspaceDocument | undefined, batch: WorkspaceDocument, placement: "start" | "end") {
    if (original?.version !== 2 || batch.version !== 2 || batch.actions?.length || batch.sqlActions?.length) return
    // Check closure before looking up IDs. A reference that only exists in the original
    // must fail even if the final combined document could otherwise resolve it.
    const parsed = workspaceDocumentSchema.safeParse(batch)
    if (!parsed.success || parsed.data.version !== 2) return
    const added = parsed.data
    const queryIds = allocate(original.queries, added.queries)
    const componentIds = allocate(original.components, added.components)
    const panelIds = allocate(panels(original), panels(added))
    const filterIds = allocate(pageFilters(original), pageFilters(added))
    for (const query of added.queries) query.id = queryIds.get(query.id)!
    for (const item of added.components) {
        if (item.type === "placeholder" || (item.type === "table" && item.rowsFrom)) return
        if (item.type === "detail" && item.rowFrom) {
            const { componentId } = item.rowFrom
            const parent = batch.components.find(c => c.id === componentId)
            if (parent?.type !== "table" || parent.queryId !== item.queryId || item.layout) return
            item.rowFrom.componentId = componentIds.get(parent.id)!
        }
        item.id = componentIds.get(item.id)!
        item.queryId = queryIds.get(item.queryId)!
        if (item.panel) item.panel.id = panelIds.get(item.panel.id)!
        for (const control of item.pageFilters ?? []) control.id = filterIds.get(control.id)!
        if ((item.type === "count" || item.type === "metric") && item.kpi?.openPanel) {
            item.kpi.openPanel = panelIds.get(item.kpi.openPanel)!
        }
        if (item.type === "count" && item.filtersFrom) item.filtersFrom.tableId = componentIds.get(item.filtersFrom.tableId)!
        if (item.type === "chart" && item.links) item.links = item.links.map((id) => componentIds.get(id)!)
    }
    const merged = workspaceDocumentSchema.safeParse({
        ...original, queries: [...original.queries, ...added.queries],
        components: placement === "start" ? [...added.components, ...original.components] : [...original.components, ...added.components],
    })
    return merged.success ? merged.data : undefined
}
