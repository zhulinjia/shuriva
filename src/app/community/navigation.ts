import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { Location } from "react-router"

export type CommunitySection = "workspaces" | "sources" | "settings"
export type LiveWorkspaceSelection = StoredWorkspace | "new" | null

// The temporary editor survives its first save, but two visits to its saved URL
// can refer to different mounted editors.
export function workspaceEditorKey(location: Location) {
    const selection = new URLSearchParams(location.search).get("workspace")
    return selection === "new" ? location.key : location.state?.draftEntryKey ?? selection ?? "catalog"
}
