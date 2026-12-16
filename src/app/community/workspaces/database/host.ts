import { createContext } from "react"
import type { SqlInput } from "@shared/schemas/database"
import type { WorkspaceDocument } from "@shared/schemas/workspace"

export type Host = {
    sources: ReadonlyMap<string, string>
    selected?: string
    document?: Extract<WorkspaceDocument, { version: 2 }>
    workspace?: SqlInput["workspace"]
    disabled: boolean
    apply: (document: WorkspaceDocument) => void
}

export const SqlHost = createContext<Host | null>(null)
