import { getWorkspacePrimaryKey } from "../../shared/datasource-metadata.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace-query.js"
import type { WorkspaceBindingSources } from "./runtime-validation.js"

// Both identities must come from the compiled projections. A matching output
// name alone proves neither provenance nor uniqueness.
export function rowDetailKey(sources: WorkspaceBindingSources, parent: WorkspaceQuery, detail: WorkspaceQuery) {
    if (parent.datasourceId !== detail.datasourceId || parent.table !== detail.table) return
    const table = sources.get(parent.datasourceId)?.primaryKeyTables.find(t => t.name === parent.table)
    const key = table && getWorkspacePrimaryKey(table)?.name
    if (key && parent.identity === key && detail.identity === key && parent.fields.includes(key) && detail.fields.includes(key)) return key
}
