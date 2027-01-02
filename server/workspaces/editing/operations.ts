import { isDeepStrictEqual } from "node:util"
import type { WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import type { StructureOperation, WorkspaceOperation } from "./schemas/operations.js"
import { applyStructure } from "./structure.js"

export type EditTarget = { type: "structure"; operations: WorkspaceOperation[]; placement?: "start" | "end" }

// Every batch, including title and column-only edits, has the same replay semantics.
export function replayOperations(current: WorkspaceDocument, operations: WorkspaceOperation[], placement?: EditTarget["placement"]) {
    // A borrowed layout carries a dedicated field-mapping review. Local edits
    // reference the existing view and cannot replace its definition or form.
    const firstRemovedSection = new Map<string, number>()
    for (const [index, op] of operations.entries()) {
        if (op.type !== "component.update" || !op.changes.recordEdit) continue
        const edit = op.changes.recordEdit
        if (edit.kind === "borrow" && (operations.length !== 1 || Object.keys(op.changes).length !== 1)) {
            return { issue: { path: ["operations", index], reason: "借用展示需要单独核对字段映射，请独立提交。" } }
        }
        const first = firstRemovedSection.get(op.componentId) ?? Infinity
        if ("titleRef" in edit && edit.titleRef && edit.titleRef >= first) {
            return { issue: { path: ["operations", index, "changes", "recordEdit", "titleRef"],
                reason: "前面的删除已改变分组序号，请核对分组引用和操作顺序。" } }
        }
        firstRemovedSection.set(op.componentId, edit.kind === "removeSection" ? edit.titleRef : first)
    }
    if (firstRemovedSection.size && operations.some(op => op.type === "component.update" && firstRemovedSection.has(op.componentId) &&
        (op.changes.recordView !== undefined || op.changes.form !== undefined))) {
        return { issue: { path: ["operations"], reason: "局部展示调整需要保留原展示结构和表单绑定。" } }
    }
    let description: string | undefined
    let title: string | undefined
    const changes: StructureOperation[] = []
    const positions: number[] = []
    const names = new Map<string, string>()
    for (const [index, operation] of operations.entries()) {
        if (operation.type === "workspace.describe") {
            if (description !== undefined && description !== operation.description)
                return { issue: { path: ["operations", index, "description"], reason: "同一工作台收到冲突的说明。" } }
            description = operation.description
            continue
        }
        if (operation.type === "workspace.rename") {
            if (title !== undefined && title !== operation.title) {
                return { issue: { path: ["operations", index, "title"], reason: "工作台收到两个不同的标题，请只保留一个标题。" } }
            }
            title = operation.title
            continue
        }
        if (operation.type === "component.update" && operation.changes.title !== undefined) {
            const previous = names.get(operation.componentId)
            if (previous !== undefined && previous !== operation.changes.title) {
                return { issue: { path: ["operations", index, "changes", "title"], reason: "同一个组件收到两个不同的标题，请只保留一个标题。" } }
            }
            names.set(operation.componentId, operation.changes.title)
        }
        changes.push(operation)
        positions.push(index)
    }
    const result = applyStructure(current, changes, placement)
    if ("issue" in result) {
        // Report the submitted operation, not the position after extracting workspace titles.
        const path = result.issue.path
        if (typeof path[1] === "number") path[1] = positions[path[1]]!
        return result
    }
    if (title !== undefined) result.document.title = title
    if (description !== undefined) result.document.description = description
    return { document: result.document, unchanged: isDeepStrictEqual(current, result.document) }
}

export function applyOperations(current: WorkspaceDocument, operations: WorkspaceOperation[], placement?: EditTarget["placement"]): WorkspaceDocument | undefined {
    const replay = replayOperations(current, operations, placement)
    return "issue" in replay || replay.unchanged ? undefined : replay.document
}

export function matchesEdit(current: WorkspaceDocument, draft: WorkspaceDocument, target: EditTarget): boolean {
    return isDeepStrictEqual(applyOperations(current, target.operations, target.placement), draft)
}
