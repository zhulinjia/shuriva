import type { StoredWorkspace } from "@shared/schemas/workspace-response"

export type CommunitySection = "workspaces" | "sources" | "settings"
export type LiveWorkspaceSelection = StoredWorkspace | "new" | null
