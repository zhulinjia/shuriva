import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { applyOperations, type EditTarget } from "../workspaces/editing/operations.js"
import { workspaceOperationsSchema } from "../workspaces/editing/schemas/operations.js"

/** The model chooses an operation. Its validated target limits the resulting diff. */
export function prepareWorkspaceEdit(current: WorkspaceDocument, output: unknown) {
    const parsed = workspaceOperationsSchema.safeParse(output)
    if (!parsed.success) return
    const { operations } = parsed.data
    const first = operations[0]!
    const target: EditTarget = first.type === "table.columns"
        ? { type: first.type, componentId: first.componentId, appendFields: first.appendFields }
        : first.type === "component.rename" ? { type: first.type, componentId: first.componentId }
        : first.type === "query.addFilter" ? { type: first.type, queryId: first.queryId } : { type: first.type }
    if (operations.length > 1 && (target.type !== "query.addFilter"
        || !operations.every((op) => op.type === "query.addFilter" && op.queryId === target.queryId))) return
    const document = applyOperations(current, operations)
    return document && { document, target }
}
