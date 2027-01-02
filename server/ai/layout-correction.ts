import { isDeepStrictEqual } from "node:util"
import { layoutDiagnosis } from "../../shared/workspace-layout.js"
import { layoutOperationSchema, type LayoutNode } from "../../shared/schemas/workspace-blocks/layout.js"
import { submittedLayoutSchema, supportsProposalEdit } from "./schemas/proposal-correction.js"
import { atLocation } from "./proposal-view.js"
import { rejectedInput, type Feedback } from "./validation-feedback.js"
import type { Call } from "./turn-state.js"

type Path = Feedback["path"]
export type LayoutEdit = { op: "remove"; path: Path } | { op: "place_component"; path: Path; componentIndex: number }

// A final document can include restored components, an earlier group or a
// server-side operation prefix. Only authorize a structural edit if the raw
// submission independently reproduces the full location and relationship.
export function layoutCorrections(call: Call, issues: Feedback[]) {
    if (call.tool !== "propose_workspace" || call.stage?.index ||
        (call.args.mode !== "create" && call.args.mode !== "replace")) return
    const issue = issues.find(item => item.stage === "contract" && item.constraint?.layout)
    if (!issue) return
    const tree = submittedLayoutSchema.safeParse(call.args.candidate).data
    if (!tree || new Set(tree.components.map(item => item.id)).size !== tree.components.length) return
    const problem = layoutDiagnosis(tree)
    if (!problem || !isDeepStrictEqual(problem.layout, issue.constraint?.layout) ||
        !isDeepStrictEqual(["candidate", ...problem.path], issue.path) || !supportsProposalEdit(issue.path)) return
    const { kind, missingComponentIndices } = problem.layout
    const path = issue.path
    if (kind === "id_conflict") return { rename: path, issue }
    const edits: LayoutEdit[] = []
    if (kind === "duplicate" || kind === "non_independent" || kind === "unknown" || kind === "empty") {
        edits.push({ op: "remove", path: path.slice(0, -1) })
    }
    for (const componentIndex of missingComponentIndices ?? []) edits.push({ op: "place_component", path, componentIndex })
    return edits.length ? { edits, issue } : { issue }
}

export function applyLayoutEdits(call: Call, options: LayoutEdit[], edits: LayoutEdit[]) {
    const [first] = edits
    if (!first) return
    const invalid = () => rejectedInput([{ path: ["edits"], code: "edit_path",
        reason: "只能使用本次 layoutEdits 列出的操作。同一节点不能既删除又替换，漏放项只能放一次。" }])
    const used = new Set<number>()
    for (const edit of edits) {
        if (!options.some(option => isDeepStrictEqual(option, edit))) throw invalid()
        if (edit.op === "place_component") {
            if (used.has(edit.componentIndex)) throw invalid()
            used.add(edit.componentIndex)
        }
    }
    const path = first.path
    const owner = atLocation(call.args, path.slice(0, -1))
    const key = path.at(-1)
    if (first.op === "remove") {
        if (edits.length !== 1 || !Array.isArray(owner) || typeof key !== "number" || !Object.hasOwn(owner, key)) throw invalid()
        owner.splice(key, 1)
        return
    }
    if (!owner || typeof owner !== "object" || used.size !== edits.length) throw invalid()
    for (const index of used) {
        const id = atLocation(call.args, ["candidate", "components", index, "id"])
        if (typeof id !== "string") throw invalid()
        if (key === "componentId" && used.size === 1) Reflect.set(owner, key, id)
        else if (key === "children" && "children" in owner && Array.isArray(owner.children)) {
            owner.children.push({ type: "component", componentId: id })
        } else throw invalid()
    }
}

// Compare dependencies of a relational layout rule, not a single bad ID or
// unrelated labels, sizes and styling. This key is private to the turn.
function structural(node: LayoutNode): unknown {
    return node.type === "component" ? [node.componentId, node.tab] : [node.type, node.id, node.tab,
        node.type === "container" && node.filtersBeforeId, node.children.map(structural)]
}

export function layoutFailureInput(call: Call, issue: Feedback) {
    const diagnosis = issue.constraint?.layout
    const [root, group, index, property] = issue.path
    if (!diagnosis || root !== "candidate") return
    if (diagnosis.kind === "duplicate_component" && group === "components") {
        const members = atLocation(call.args.candidate, ["components"])
        if (Array.isArray(members)) return [diagnosis, members.map(c => atLocation(c, ["id"]))]
    }
    if (group === "operations" && typeof index === "number" && property === "layout") {
        const operation = layoutOperationSchema.safeParse(atLocation(call.args.candidate, [group, index])).data
        if (operation?.type === "layout.replace") return [diagnosis, operation.nodeId, structural(operation.layout)]
    }
    if (group !== "layout") return
    const tree = submittedLayoutSchema.safeParse(call.args.candidate).data
    if (tree) return [diagnosis, tree.components, structural(tree.layout)]
}
