import assert from "node:assert/strict"
import test from "node:test"
import { workspaceRequest } from "../../server/ai/schemas/workspace-request.js"
import { workspaceOperationsSchema } from "../../server/workspaces/editing/schemas/operations.js"

const componentId = "list"
const field = "item"

test("retired display contracts fail without granting a partial structural edit", () => {
    const rename = { kind: "rename", targetId: componentId, title: "新标题" }
    assert.equal(workspaceRequest.safeParse({ actions: [rename] }).success, false)
    for (const action of [
        { kind: "formatField", role: "column", targetId: componentId, field, display: { format: "number" } },
        { kind: "displayRule", targetId: componentId, field, operation: "add", conditions: [{ operator: "isEmpty" }], result: "-" },
    ]) for (const actions of [[action], [rename, action], [action, rename]]) {
        assert.equal(workspaceRequest.safeParse({ actions }).success, false)
    }
    const valid = { type: "component.update", componentId, changes: { columns: [{ field, width: 160 }] } }
    assert.ok(workspaceOperationsSchema.safeParse({ operations: [valid] }).success)
    for (const op of [
        { type: "column.format", componentId, field, display: { format: "date" } },
        { ...valid, clearDictionaryColors: true },
        ...["displayPlan", "format", "rules", "dictionary", "formula", "precision", "emptyText"].map(key =>
            ({ ...valid, changes: { columns: [{ field, [key]: "retired" }] } })),
    ]) assert.equal(workspaceOperationsSchema.safeParse({ operations: [valid, op] }).success, false)
})
