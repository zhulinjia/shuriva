import { workspaceOperationsSchema } from "../../server/workspaces/editing/schemas/operations.js"
import { test } from "node:test"
import assert from "node:assert/strict"
import { workspaceRequest, materializeRequest } from "../../server/ai/schemas/workspace-request.js"
import { ownedOperation, ownedPatch } from "../../server/ai/schemas/owned-operations.js"

test("workspace inputs reject retired declarations, mixed destinations and forged display settings", () => {
    const create = { queries: [], components: [] }
    for (const input of [{ actions: [] }, { mode: "create", candidate: create }, { version: 3 },
        { independent: true }, { presentation: "live" }, { checkpoint: true }, { stage: { more: true } }]) {
        assert.equal(workspaceRequest.safeParse({ create, ...input }).success, false)
    }
    for (const input of [{}, { create, replace: create }, { create: { ...create, version: 3 } },
        { create, operations: [{ type: "workspace.rename", title: "x" }] }]) {
        assert.ok(materializeRequest(workspaceRequest.parse(input)).error)
    }
    const view = { type: "component.derive", componentId: "trend", chartType: "bar" }
    assert.ok(ownedOperation.safeParse(view).success)
    for (const extra of [{ queryId: "hidden" }, { componentId: undefined }, { chartType: "unknown" }])
        assert.equal(ownedOperation.safeParse({ ...view, ...extra }).success, false)
    const update = { type: "component.update", componentId: "trend", changes: { drilldown: { fields: ["id"] } } }
    assert.ok(ownedPatch.safeParse(update).success)
    for (const extra of [{ ownerId: "another" }, { queryId: "other" }, { sql: "SELECT id FROM reports" }])
        assert.equal(ownedPatch.safeParse({ ...update, changes: { drilldown: { ...update.changes.drilldown, ...extra } } }).success, false)
})

test("only an explicit blank description can clear the existing value", () => {
    const describe = { type: "workspace.describe" }
    assert.equal(workspaceOperationsSchema.safeParse({ operations: [describe] }).success, false)
    assert.ok(workspaceOperationsSchema.safeParse({ operations: [{ ...describe, description: "" }] }).success)
    assert.equal(workspaceOperationsSchema.safeParse({ operations: [
        { type: "column.width", componentId: "table", field: "id", width: 156 },
    ] }).success, false)
})
