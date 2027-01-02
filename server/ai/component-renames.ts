import { isDeepStrictEqual } from "node:util"
import type { LayoutNode } from "../../shared/schemas/workspace-blocks/layout.js"
import { renameCandidateSchema } from "./schemas/proposal-correction.js"
import type { Call, Turn } from "./turn-state.js"
import { DRAFT_FEEDBACK_LIMIT, type Feedback } from "./validation-feedback.js"

type Path = Feedback["path"]
type Rename = { componentIndex: number; id: string }
type Conflict = { componentIndices: number[]; references: Path[]; totalReferences: number }
type Result = { conflicts: Conflict[]; renames: Rename[] }
// Only propose fresh identifiers for unreferenced duplicates. The model must
// resolve ambiguous ownership in explicit layouts or dependent operations.
export function componentRenames(call: Call, issues: Feedback[], turn?: Turn): Result {
    const result: Result = { conflicts: [], renames: [] }
    if (call.tool !== "propose_workspace" || !issues.some(i => i.constraint?.layout?.kind === "duplicate_component")) return result
    const tree = renameCandidateSchema.safeParse(call.args.candidate).data
    if (!tree) return result
    const members = new Map<string, number[]>()
    for (const [index, c] of tree.components.entries()) {
        const indices = members.get(c.id) ?? []
        indices.push(index)
        members.set(c.id, indices)
    }
    const groups = [...members].filter(([, indices]) => indices.length > 1)
    const refs: { id: string; path: Path }[] = []
    const used = new Set(members.keys())
    function visit(node: LayoutNode, path: Path) {
        if (node.type === "component") {
            refs.push({ id: node.componentId, path: [...path, "componentId"] })
            return
        }
        used.add(node.id)
        if (node.type === "container" && node.filtersBeforeId)
            refs.push({ id: node.filtersBeforeId, path: [...path, "filtersBeforeId"] })
        node.children.forEach((child, i) => visit(child, [...path, "children", i]))
    }
    if (tree.layout) visit(tree.layout, ["candidate", "layout"])
    for (const [index, c] of tree.components.entries()) {
        for (const key of ["rowFrom", "rowsFrom"] as const) if (c[key])
            refs.push({ id: c[key].componentId, path: ["candidate", "components", index, key, "componentId"] })
        if (c.subview) refs.push({ id: c.subview.ownerId, path: ["candidate", "components", index, "subview", "ownerId"] })
    }
    tree.actions?.forEach((action, i) => refs.push({ id: action.trigger.componentId, path: ["candidate", "actions", i, "trigger", "componentId"] }))
    for (const [index, t] of (turn?.pendingTransforms ?? []).entries()) {
        refs.push({ id: t.componentId, path: ["pendingTransforms", index, "componentId"] })
    }
    const missing = new Set(refs.filter(r => !used.has(r.id)).map(r => r.id))
    for (const [id, indices] of groups) {
        const related = refs.filter(r => r.id === id || missing.has(r.id)).map(r => r.path)
        result.conflicts.push({ componentIndices: indices, references: related.slice(0, DRAFT_FEEDBACK_LIMIT), totalReferences: related.length })
    }
    if (call.args.mode !== "create" || call.stage || call.args.checkpoint || call.args.taskProgress ||
        turn?.checkpoint || turn?.resumed || turn?.pendingTransforms?.length || call.args.pendingTransforms ||
        turn?.targetId || turn?.privateContext || turn?.privateTask || turn?.inspections?.active ||
        tree.actions?.length || tree.components.some(c => c.rowFrom || c.rowsFrom || c.subview)) return result
    // The contract location must be reproduced by the model's own revision.
    for (const [id, indices] of groups) {
        const [first, ...rest] = indices
        if (!rest.every(i => issues.some(issue => issue.stage === "contract" &&
            isDeepStrictEqual(issue.path, ["candidate", "components", i, "id"]) &&
            isDeepStrictEqual(issue.constraint?.layout, { kind: "duplicate_component", componentIndex: i,
                relatedPath: ["components", first, "id"] })))) continue
        if (!tree.layout && !missing.size && !refs.some(r => r.id === id)) {
            let suffix = 1
            for (const componentIndex of rest) {
                while (used.has("component_" + suffix)) suffix++
                const fresh = "component_" + suffix
                used.add(fresh)
                result.renames.push({ componentIndex, id: fresh })
            }
        }
    }
    return result
}
