import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { Location } from "react-router"

export type CommunitySection = "workspaces" | "sources" | "settings" | "ai-logs"
export type LiveWorkspaceSelection = StoredWorkspace | "new" | null

export function executionLocation(traceId?: string) {
    return "/community?section=ai-logs" + (traceId ? "&trace=" + encodeURIComponent(traceId) : "")
}

// The temporary editor survives its first save, but two visits to its saved URL
// can refer to different mounted editors.
export function workspaceEditorKey(location: Location) {
    const selection = new URLSearchParams(location.search).get("workspace")
    return selection && selection !== "new" ? location.state?.draftEntryKey ?? location.key : location.key
}
