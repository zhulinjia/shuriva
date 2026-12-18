import type { WorkspaceDocument } from "@shared/schemas/workspace"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import { workspaceSourceIds } from "@shared/workspace-sources"
import { hiddenComponentIds } from "../component-management"
import type { VersionReadScope, WorkspaceQueryScope } from "./use-workspace-component"
import type { DraftLog } from "../draft-log"
import type { TableStates } from "./workspace-events"
import { componentReadKey, pageFilterBindings, tableInteractionKey } from "./workspace-filter-state"

type DetailComponent = Extract<WorkspaceDocument["components"][number], { type: "detail" }>

function getQueryScope(document: WorkspaceDocument, id: string, saved: StoredWorkspace | null, instance: string, api: boolean, draft?: DraftLog): WorkspaceQueryScope {
    const key = componentReadKey(document, id)
    const version = saved ? { id: saved.id, revision: saved.revision } : undefined
    if (version && saved && (document === saved.document || !api && key === componentReadKey(saved.document, id))) {
        return { kind: "saved", version }
    }
    return { kind: "draft", instance, binding: key, baseline: version ?? draft?.baseline, draftId: version ? undefined : draft?.id }
}

export function getWorkspaceBindings(
    document: WorkspaceDocument, saved: StoredWorkspace | null, instance: string, preview?: VersionReadScope, draft?: DraftLog,
) {
    const queries = new Map(document.queries.map((query) => [query.id, query]))
    const showSource = workspaceSourceIds(document).length > 1
    const linkedDetails = new Map<string, DetailComponent>()
    const hidden = hiddenComponentIds(document)
    const visible = document.components.filter(component => !hidden.has(component.id))
    const linkedTables = new Map<string, { keyField: string; keyType: "text" | "integer"; children: string[] }>()
    for (const component of visible) {
        if (component.type === "detail" && component.rowFrom) linkedDetails.set(component.rowFrom.componentId, component)
        if (component.type === "table" && component.rowsFrom) {
            const { componentId, keyField, keyType } = component.rowsFrom
            const parent = linkedTables.get(componentId) ?? { keyField, keyType, children: [] }
            parent.children.push(component.id)
            linkedTables.set(componentId, parent)
        }
    }
    const filters = pageFilterBindings({ ...document, components: visible })
    const tables: TableStates<WorkspaceQueryScope> = new Map()
    const reads = new Map<string, WorkspaceQueryScope>()
    for (const component of visible) {
        const api = component.type !== "placeholder" && !!queries.get(component.queryId)?.api
        reads.set(component.id, preview ?? getQueryScope(document, component.id, saved, instance, api, draft))
        if (component.type !== "table") continue
        tables.set(component.id, {
            key: tableInteractionKey(document, component.id, filters.filterKeys),
            offset: queries.get(component.queryId)?.offset ?? 0,
        })
    }
    return { ...filters, queries, showSource, linkedDetails, linkedTables, tables, reads, hidden }
}
