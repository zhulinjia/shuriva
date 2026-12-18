import { workspaceSourceIds } from "../../shared/workspace-sources.js"
import type { StoredWorkspace } from "../../shared/schemas/workspace-response.js"
import type { WorkspaceVersions } from "../../shared/schemas/workspace-versions.js"
import type { VersionSnapshot } from "./history.js"
import { describeVersionChanges, versionLabel } from "./version-changes.js"

// Summarize on the server. Never expose old documents, query values or action credentials.
export function describeVersions(
    current: StoredWorkspace, history: VersionSnapshot[], hasSource: (id: string) => boolean,
): WorkspaceVersions {
    const known = new Map<string, boolean>()
    const entries: VersionSnapshot[] = [current, ...history.map((entry) => {
        const readable = entry.document && workspaceSourceIds(entry.document).every((datasourceId) => {
            if (!known.has(datasourceId)) known.set(datasourceId, hasSource(datasourceId))
            return known.get(datasourceId)
        })
        return readable ? entry : { revision: entry.revision }
    })]
    return {
        revision: current.revision,
        versions: entries.map(({ revision, updatedAt, document }, index) => {
            const previous = entries[index + 1]
            const restoreChanges = document ? describeVersionChanges(current.document, document) : []
            const available = !!document
            return {
                revision, updatedAt, available,
                title: document ? versionLabel(document.title) : "版本不可用",
                operation: previous?.replacedBy,
                restoredFrom: previous?.restoredFrom,
                identical: available && !restoreChanges.length,
                changes: document && previous?.document ? describeVersionChanges(previous.document, document) : [],
                restoreChanges,
            }
        }),
    }
}
