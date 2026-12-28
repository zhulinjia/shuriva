import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { manageComponent } from "../../src/app/community/workspaces/component-management.js"
import { insertChoices } from "../../src/app/community/workspaces/insert-fields.js"
import { nativeQuery, testAccess } from "../fixtures/native-query.js"

function base() {
    return workspaceDocumentSchema.parse({
        version: 2, title: "编辑", queries: [nativeQuery(randomUUID(), "SELECT id, name FROM records",
            "records", ["id", "name"], { identity: "id" })],
        components: [{ id: "t", type: "table", title: "客户", queryId: "q" }],
    })
}

const fields = [{ field: "id", input: "number" as const }, { field: "name", required: true, label: "联系人" }]

test("manual setup updates only the chosen table, with one shared field list and an insert-only primary key input", () => {
    const original = base()
    const both = manageComponent(original, "t", { action: "recordActions", insert: true, updateEntry: "both", fields })
    const mixed = both.components[0]
    assert.ok(mixed?.type === "table")
    assert.deepEqual(mixed.form, { keyField: "id", operations: ["insert", "update"], updateEntry: "both", fields })
    const row = manageComponent(both, "t", { action: "recordActions", insert: false, updateEntry: "row", fields })
    const component = row.components[0]
    assert.ok(component?.type === "table")
    assert.deepEqual(component.form, { keyField: "id", operations: ["update"], updateEntry: "row", fields: [fields[1]] })
    assert.deepEqual(manageComponent(row, "t", { action: "recordActions", insert: false, fields: [] }), original)
    assert.throws(() => manageComponent(original, "t", { action: "recordActions", insert: false, updateEntry: "row",
        fields: [{ field: "id" }] }))
    assert.throws(() => manageComponent(original, "t", { action: "recordActions", insert: false, updateEntry: "row",
        fields: [{ field: "unknown" }] }))
})

test("manual setup preserves existing delete and button order, and cannot create delete on its own", () => {
    const original = base()
    const target = original.components[0]
    assert.ok(target?.type === "table")
    target.form = { keyField: "id", operations: ["delete", "insert"], fields }
    const mixed = manageComponent(original, "t", { action: "recordActions", insert: true, updateEntry: "toolbar", fields })
    const next = mixed.components[0]
    assert.ok(next?.type === "table")
    assert.deepEqual(next.form?.operations, ["delete", "insert", "update"])
    const remaining = manageComponent(mixed, "t", { action: "recordActions", insert: false, fields: [] }).components[0]
    assert.ok(remaining?.type === "table")
    assert.deepEqual(remaining.form, { keyField: "id", operations: ["delete"], fields: [] })
    assert.deepEqual(target.form.operations, ["delete", "insert"])
})

test("manual setup refuses mismatched identities, read-only sources, standalone forms and tables owned by a parent", () => {
    const original = base()
    const query = original.queries[0]!
    const table = original.components[0]!
    assert.ok(table.type === "table")
    const schema: DatasourceSchema = {
        warnings: [], preferences: emptyDatasourcePreferences(),
        tables: [{ name: "records", kind: "table", columns: [
            { name: "id", type: "integer", nullable: false, primaryKeyPosition: 1 },
            { name: "name", type: "text" },
        ] }],
    }
    schema.preferences.access = testAccess(schema.tables)
    assert.notEqual(typeof insertChoices(schema, query, table), "string")
    assert.equal(typeof insertChoices(schema, { ...query, identity: "name" }, table), "string")
    assert.equal(typeof insertChoices({ ...schema, fileRevision: 1 }, query, table), "string")
    const change = { action: "recordActions" as const, insert: true, fields }
    table.form = { standalone: "button", keyField: "id", operations: ["insert"], fields }
    assert.throws(() => manageComponent(original, "t", change))
    delete table.form
    table.subview = { mode: "drawer", event: "point", ownerId: "chart", title: "明细" }
    assert.equal(typeof insertChoices(schema, query, table), "string")
    assert.throws(() => manageComponent(original, "t", change))
})
