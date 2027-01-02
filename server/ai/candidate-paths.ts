import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { WorkspaceOperation } from "../workspaces/editing/schemas/operations.js"
import type { Proposal } from "./schemas/workspace-tool-input.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"

type Path = WorkspaceDraftIssue["path"]

function element(container: unknown, key: string, position: number): unknown {
    if (!container || typeof container !== "object" || !Object.hasOwn(container, key)) return
    const list: unknown = Reflect.get(container, key)
    return Array.isArray(list) ? list[position] : undefined
}

// The stored document may have a different order from the submitted batch.
// Only project back to a unique submitted owner. Never turn an index of a
// retained component, server-planned operation or merged column into a patch.
function operationPath(document: unknown, operations: readonly WorkspaceOperation[], path: Path): Path {
    const [root, position, ...tail] = path
    if (root !== "components" && root !== "queries") return path
    if (typeof position !== "number") return ["operations"]
    const item = element(document, root, position)
    if (!item || typeof item !== "object" || !("id" in item)) return ["operations"]
    const matches: Path[] = []
    for (const [index, op] of operations.entries()) {
        const base = ["operations", index]
        if (root === "queries") {
            if ("query" in op && op.query.id === item.id) matches.push([...base, "query", ...tail])
            continue
        }
        if ("component" in op && op.component.id === item.id) matches.push([...base, "component", ...tail])
        if (!("componentId" in op) || op.componentId !== item.id) continue
        const [key, slot, ...rest] = tail
        if (op.type !== "component.update") continue
        const patch = op.changes
        if (typeof key !== "string" || !Object.hasOwn(patch, key)) continue
        base.push("changes")
        if ((key === "columns" || key === "fieldLabels") && typeof slot === "number") {
            const cell = element(item, key, slot)
            const list: unknown = Reflect.get(patch, key)
            if (!cell || typeof cell !== "object" || !("field" in cell) || !Array.isArray(list)) continue
            const at = list.findIndex(field => field.field === cell.field)
            if (at >= 0) matches.push([...base, key, at, ...rest])
        } else matches.push([...base, ...tail])
    }
    return matches.length === 1 ? matches[0]! : ["operations"]
}

export function candidateIssues(input: Proposal, document: unknown, operations: readonly WorkspaceOperation[] | undefined,
    issues: WorkspaceDraftIssue[]) {
    if (operations) return issues.map(issue => ({ ...issue, path: operationPath(document, operations, issue.path) }))
    if (input.mode === "replace") return issues.map(issue => {
        // Restoring private subviews can shift both arrays. A retained entry
        // has no editable counterpart in the submitted replacement.
        const [root, position, ...tail] = issue.path
        if ((root !== "components" && root !== "queries") || typeof position !== "number") return issue
        const item = element(document, root, position)
        const submitted = input.candidate[root]
        if (!item || typeof item !== "object" || !("id" in item) || typeof item.id !== "string" ||
            !Array.isArray(submitted)) return { ...issue, path: [root] }
        const merged: unknown = document && typeof document === "object" && Reflect.get(document, root)
        if (Array.isArray(merged) && merged.length === submitted.length &&
            merged.every((entry, i) => entry?.id === submitted[i]?.id)) return issue
        const matches = submitted.flatMap((entry, i) => entry?.id === item.id ? [i] : [])
        return { ...issue, path: matches.length === 1 ? [root, matches[0]!, ...tail] : [root] }
    })
    if (input.mode === "count") return issues.map(issue => {
        const [root, , key, ...rest] = issue.path
        const path = root === "components" && typeof key === "string" && Object.hasOwn(input.candidate, key) ? [key, ...rest] : []
        return { ...issue, path }
    })
    return issues
}

// An isolated addition appends its queries in batch order and can allocate new
// IDs on collision. Carry the correspondence through to the database preflight.
export function queryPaths(operations: readonly WorkspaceOperation[], original: WorkspaceDocument | undefined, result: WorkspaceDocument) {
    const paths = new Map<string, (string | number)[]>()
    const before = new Set(original?.queries.map(query => query.id))
    const added = result.queries.filter(query => !before.has(query.id))
    let next = 0
    for (const [index, op] of operations.entries()) {
        if (!("query" in op)) continue
        const bound = op.type === "query.add" ? added[next++] : op.query
        if (bound && bound.sql === op.query.sql && bound.datasourceId === op.query.datasourceId) {
            paths.set(bound.id, ["operations", index, "query", "sql"])
        }
    }
    return paths
}
