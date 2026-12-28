import { isApiEngine } from "../../../shared/schemas/datasource.js"
import type { z } from "zod"
import type { directoryToolLabels } from "../../../shared/assistant-tool-labels.js"
import type { listDatasetsInputSchema } from "../schemas/workspace-tool-input.js"
import type { WorkspaceToolContext, WorkspaceToolSource } from "./types.js"
import { bindingIssue } from "./diagnostic.js"

type Input = z.output<typeof listDatasetsInputSchema>
type Directory = Pick<WorkspaceToolContext, "sources" | "getDataset">

// Column matches can select a table. No fields, operation definitions,
// binding receipts or callbacks cross into a directory reader's result.
function searchDirectory(sources: Directory["sources"], getDataset: Directory["getDataset"], keyword: string) {
    return sources.flatMap(source => {
        const engine = source.actions?.[0]?.engine
        const protocol = engine && isApiEngine(engine) ? engine : undefined
        return source.tables
            .filter(table => `${table.name} ${table.description ?? ""}`.toLowerCase().includes(keyword) ||
                !!getDataset(source.id, table.name)?.columns.some(c =>
                    c.name.toLowerCase().includes(keyword) || c.description?.toLowerCase().includes(keyword)))
            .map(table => ({
                sourceId: source.id, tableName: table.name, kind: protocol ?? table.kind,
                description: table.description?.slice(0, 200),
            }))
    })
}

type Matches = ReturnType<typeof searchDirectory>
type Hint = Pick<Matches[number], "sourceId" | "tableName">

export function directoryRead<Name extends keyof typeof directoryToolLabels, Output>(definition: {
    name: Name
    access: "directory"
    mode: "single" | "parallel"
    description: string
    inputSchema: typeof listDatasetsInputSchema
    available?(sourceCount: number): boolean
    project(matches: Matches, cursor: number, suggestions?: Hint[]): Output
    empty(data: object): boolean
}) {
    function available(sources: readonly WorkspaceToolSource[]) {
        return definition.access === "directory" && sources.length > 0 && (definition.available?.(sources.length) ?? true)
    }
    return {
        name: definition.name, description: definition.description, inputSchema: definition.inputSchema,
        mode: definition.mode, empty: definition.empty, available,
        execute({ sourceId, search, cursor = 0 }: Input, { sources, getDataset }: Directory) {
            const scoped = sources.filter(source => !sourceId || source.id === sourceId)
            if (!available(sources) || !scoped.length)
                return bindingIssue(["sourceId"], "请从本次授权目录选择来源。", "source", true)
            const matches = searchDirectory(scoped, getDataset, search?.toLowerCase() ?? "")
            const suggestions = !cursor && search && !matches.length ? scoped.flatMap(source =>
                source.tables.map(({ name }) => ({ sourceId: source.id, tableName: name }))) : undefined
            return { ok: true as const, data: definition.project(matches, cursor, suggestions) }
        },
    }
}
