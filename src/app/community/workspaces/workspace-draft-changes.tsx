import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { reviewWorkspaceEdit } from "./review-workspace-edit"

export function WorkspaceDraftChanges({
    previous,
    draft,
    sourceNames,
}: {
    previous: WorkspaceDocument
    draft: WorkspaceDocument
    sourceNames: ReadonlyMap<string, string>
}) {
    const changes = reviewWorkspaceEdit(previous, draft, sourceNames)
    if (!changes.length) return null
    return (
        <details className="mt-4 rounded-lg border bg-card px-4 py-3 text-sm">
            <summary className="cursor-pointer font-medium">查看草稿变更（{changes.length} 项）</summary>
            <ul className="mt-2 grid gap-2 wrap-anywhere">
                {changes.map((change, index) => <li key={index}>{change}</li>)}
            </ul>
        </details>
    )
}
