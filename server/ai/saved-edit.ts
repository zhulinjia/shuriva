import { isDeepStrictEqual } from "node:util"
import { recordEdit } from "../../shared/recent-edits.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { fieldTargets } from "../workspaces/editing/presentation-plan.js"

// Sealed with the immediately preceding proposal. Store positions only, never
// column values, labels, styling literals or a second copy of the document.
export function editPositions(before: WorkspaceDocument, after: WorkspaceDocument, id: string, revision: number) {
    const changes = recordEdit(before, { id, document: after, revision }).turns[0]
    if (!changes?.length || changes.some(item => item.subviewId)) return
    const oldFields = fieldTargets(before)
    const newFields = fieldTargets(after)
    const targets = changes.map(({ id, change }) => {
        const index = after.components.findIndex(c => c.id === id)
        const fields = oldFields && newFields?.[id]?.flatMap((value, i) =>
            isDeepStrictEqual(oldFields[id]?.[i], value) ? [] : [i])
        return { index, change, fields: fields?.length ? fields : undefined }
    })
    return { revision, targets }
}

export type EditPositions = NonNullable<ReturnType<typeof editPositions>>

const maxBytes = 1536
const fits = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) <= maxBytes

// Positions refer to the exact saved revision. Only re-emit identifiers that
// already occur in the current root component and public field directories.
export function visibleEdit(saved: WorkspaceDocument, edit: EditPositions,
    roots: { id: string }[], fields: ReturnType<typeof fieldTargets>) {
    const targets = []
    const componentIndexes = { added: [] as number[], updated: [] as number[], moved: [] as number[] }
    const fieldIndexes: Record<number, number[]> = {}
    const fieldCounts: Record<number, number> = {}
    const original = edit.targets.some(item => item.fields) && fieldTargets(saved)
    for (const item of edit.targets) {
        const component = saved.components[item.index]
        if (!component || component.type === "placeholder") return
        const index = roots.findIndex(c => c.id === component.id)
        if (index < 0) return
        const id = component.id
        const current = fields?.[id]
        const names = item.fields?.map(i => original && original[id]?.[i]?.field)
        if (names) {
            const positions = names.map(name => current?.findIndex(entry => entry.field === name) ?? -1)
            if (positions.some(i => i < 0)) return
            fieldIndexes[index] = positions
            fieldCounts[index] = positions.length
        }
        componentIndexes[item.change].push(index)
        targets.push({ id, change: item.change, ...(names && { fields: names }) })
    }
    if (targets.length <= 8 && fits(targets)) return targets
    // All indices are relative to this turn's authorized directories, never to
    // private positions in the saved document. Keep every changed component.
    const compact = { total: targets.length, zeroBased: true, componentIndexes, fieldIndexes }
    if (fits(compact)) return compact
    return { total: targets.length, zeroBased: true, componentIndexes, fieldCounts, fieldsOmitted: true }
}
