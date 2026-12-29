import assert from "node:assert/strict"
import test from "node:test"
import { editPlanSchema } from "../../server/workspaces/editing/schemas/edit-plan.js"
import { workspaceOperationsSchema } from "../../server/workspaces/editing/schemas/operations.js"
import { deliveryTargetSchema } from "../../server/ai/schemas/delivery-target.js"

const componentId = "list"
const field = "item"

test("retired display contracts fail without granting a partial structural edit", () => {
    const rename = { kind: "rename", targetId: componentId, title: "新标题" }
    assert.ok(editPlanSchema.safeParse({ actions: [rename] }).success)
    for (const action of [
        { kind: "formatField", role: "column", targetId: componentId, field, display: { format: "number" } },
        { kind: "displayRule", targetId: componentId, field, operation: "add", conditions: [{ operator: "isEmpty" }], result: "-" },
    ]) for (const actions of [[action], [rename, action], [action, rename]]) {
        assert.equal(editPlanSchema.safeParse({ actions }).success, false)
    }
    const valid = { type: "table.columns", componentId, columns: [{ field, width: 160 }] }
    assert.ok(workspaceOperationsSchema.safeParse({ operations: [valid] }).success)
    for (const op of [
        { type: "column.format", componentId, field, display: { format: "date" } },
        { ...valid, clearDictionaryColors: true },
        ...["displayPlan", "format", "rules", "dictionary", "formula", "precision", "emptyText"].map(key =>
            ({ ...valid, columns: [{ field, [key]: "retired" }] })),
    ]) assert.equal(workspaceOperationsSchema.safeParse({ operations: [valid, op] }).success, false)
    const target = { taskId: "t", componentId, field, kind: "column" }
    assert.ok(deliveryTargetSchema.safeParse({ ...target, check: "transform" }).success)
    for (const extra of [{ check: "display" }, { expectedDisplay: { format: "plain" } }, { kind: "color" }, { kind: "dictionary" }]) {
        assert.equal(deliveryTargetSchema.safeParse({ ...target, ...extra }).success, false)
    }
})
