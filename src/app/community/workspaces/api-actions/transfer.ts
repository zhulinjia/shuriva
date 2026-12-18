import type { ApiActionDefinition, ApiPrepare, ApiRecords, ApiTransfer } from "@shared/schemas/api-action"
import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import { canTransferFrom } from "@shared/workspace-api-transfer"

export type Target = Pick<ApiPrepare, "workspaceId" | "revision" | "actionId">
export type RecordOption = { componentId: string; title: string; label: string; query: WorkspaceQuery }
export type Selection = {
    source: string
    datasourceId: string
    transfer: Omit<ApiTransfer, "allowed">
    values: ApiRecords["rows"][number]["values"]
}

export function recordOptions(document: WorkspaceDocument, names: ReadonlyMap<string, string>): RecordOption[] {
    return document.components.flatMap(item => {
        if (item.type === "placeholder" || !canTransferFrom(document, item.id)) return []
        const query = document.queries.find(q => q.id === item.queryId)
        if (!query) return []
        return [{ componentId: item.id, title: item.title,
            label: [names.get(query.datasourceId), item.title, query.table].filter(Boolean).join(" · "), query }]
    })
}

export function accepts(input: ApiActionDefinition["inputs"][number], value: unknown) {
    if (input.list || value === undefined) return false
    if (value === null) return false
    if (input.required && value === "" || input.choices && !input.choices.includes(String(value))) return false
    return input.type === "integer" ? Number.isSafeInteger(value) : typeof value === input.type
}
