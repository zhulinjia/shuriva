import { isDeepStrictEqual } from "node:util"
import { recordEdit } from "../../shared/recent-edits.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { formatTargets } from "../workspaces/editing/presentation-plan.js"

// Sealed with the immediately preceding proposal. Store positions only, never
// column values, labels, styling literals or a second copy of the document.
export function editPositions(before: WorkspaceDocument, after: WorkspaceDocument, id: string, revision: number) {
    const changes = recordEdit(before, { id, document: after, revision }).turns[0]
    if (!changes?.length || changes.length > 8 || changes.some(item => item.subviewId)) return
    const oldFields = formatTargets(before)
    const newFields = formatTargets(after)
    const targets = changes.map(({ id, change }) => {
        const index = after.components.findIndex(c => c.id === id)
        const fields = oldFields && newFields?.[id]?.flatMap((value, i) =>
            isDeepStrictEqual(oldFields[id]?.[i], value) ? [] : [i])
        return { index, change, fields: fields?.length && fields.length <= 8 ? fields : undefined }
    })
    return { revision, targets }
}

export type EditPositions = NonNullable<ReturnType<typeof editPositions>>

// Positions refer to the exact saved revision. Only re-emit identifiers that
// already occur in the current root component and public field directories.
export function visibleEdit(saved: WorkspaceDocument, edit: EditPositions,
    roots: { id: string }[], fields: ReturnType<typeof formatTargets>) {
    const targets = []
    const original = edit.targets.some(item => item.fields) && formatTargets(saved)
    for (const item of edit.targets) {
        const component = saved.components[item.index]
        if (!component || !roots.some(c => c.id === component.id)) return
        const id = component.id
        const current = fields?.[id]
        const names = item.fields?.map(i => original && original[id]?.[i]?.field)
        if (names?.some(name => !name || !current?.some(entry => entry.field === name))) return
        targets.push({ id, change: item.change, ...(names && { fields: names }) })
    }
    if (Buffer.byteLength(JSON.stringify(targets)) <= 1536) return targets
}
