import { createContext } from "react"
import type { SqlInput } from "@shared/schemas/database"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { isApiEngine, type PublicDatasource } from "@shared/schemas/datasource"

export type Host = {
    sources: ReadonlyMap<string, string>
    selected?: string
    document?: WorkspaceDocument
    workspace?: SqlInput["workspace"]
    disabled: boolean
    apply: (document: WorkspaceDocument) => void
}

export const SqlHost = createContext<Host | null>(null)

export function sqlTargets(entries: readonly PublicDatasource[], preferred: readonly string[]) {
    const sources = new Map(entries.filter(item => !isApiEngine(item.engine)).map(item => [item.id, item.name]))
    return { sources, selected: preferred.find(id => sources.has(id)) }
}
