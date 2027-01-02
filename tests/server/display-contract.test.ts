import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { workspaceOperationsSchema } from "../../server/workspaces/editing/schemas/operations.js"
import { storedWorkspaceDocumentSchema } from "../../shared/schemas/workspace-response.js"
import { workspaceDocumentSchema, workspaceProposalSchema } from "../../shared/schemas/workspace.js"

const datasourceId = randomUUID()
const query = {
    id: "q",
    datasourceId,
    table: "items",
    fields: ["email", "status"],
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT email, status FROM items",
}
const table = { type: "table", id: "t", queryId: "q", title: "明细" }
const plain = { field: "email", label: "邮箱", width: 160 }
const raw = (column: object) => ({ version: 3, title: "记录", queries: [query], components: [{ ...table, columns: [column] }] })

test("only column structure can enter proposals, edits, storage or rendering", () => {
    const edit = (column: object) => ({ operations: [{ type: "component.update", componentId: table.id, changes: { columns: [column] } }] })
    assert.ok(workspaceOperationsSchema.safeParse(edit(plain)).success)
    for (const patch of [
        { format: "plain" }, { format: "datetimeMinute", timeZone: "Asia/Shanghai" }, { showTimeZone: false },
        { currency: "CNY" }, { scale: "percent" }, { precision: 2 }, { emptyText: "-" }, { showUnit: true },
        { dictionary: [{ value: 1, label: "one" }] }, { rules: [] }, { displayPlan: { version: 1, rules: [] } },
        { formula: "v" }, { source: "v => v" }, { format: "maskedPhone" },
    ]) {
        const column = { ...plain, ...patch }
        for (const schema of [workspaceProposalSchema, workspaceDocumentSchema, storedWorkspaceDocumentSchema]) {
            assert.ok(schema.safeParse(raw(plain)).success)
            assert.equal(schema.safeParse(raw(column)).success, false, JSON.stringify(patch))
        }
        assert.equal(workspaceOperationsSchema.safeParse(edit(column)).success, false)
    }
    for (const type of ["displayRule", "formatField", "column.format"]) {
        assert.equal(workspaceOperationsSchema.safeParse({ operations: [{ type, componentId: table.id, field: plain.field }] }).success, false)
    }
})
