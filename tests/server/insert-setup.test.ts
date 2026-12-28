import { nativeQuery, testAccess, readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { insertChoices, moveInsertField } from "../../src/app/community/workspaces/insert-fields.js"

const schema: DatasourceSchema = {
    warnings: [], preferences: emptyDatasourcePreferences(),
    tables: [{ name: "records", kind: "table", columns: [
        { name: "id", type: "integer", nullable: false, primaryKeyPosition: 1 },
        { name: "name", type: "text", nullable: false, hasDefault: false },
        { name: "status", type: "text", hasDefault: true },
        { name: "computed", type: "text", generated: true },
        { name: "other", type: "text" },
    ] }],
}
schema.preferences.access = testAccess(schema.tables)
const document = workspaceDocumentSchema.parse({
    version: 2, title: "登记", queries: [nativeQuery(randomUUID(), "SELECT id, name, status, computed FROM records",
        "records", ["id", "name", "status", "computed"], { identity: "id" })],
    components: [{ id: "t", type: "table", title: "列表", queryId: "q", columns: [{ field: "name", label: "姓名" }] }],
})
const query = document.queries[0]!
function choices(source: DatasourceSchema) {
    const table = document.components[0]!
    assert.ok(table.type === "table")
    return insertChoices(source, query, table)
}

test("offer only original query fields with readable values and permitted write requests", () => {
    const source = structuredClone(schema)
    assert.equal(typeof choices(source), "string", "generated columns block writes to the entire table")
    source.tables[0]!.columns = source.tables[0]!.columns.filter(c => !c.generated)
    const available = choices(source)
    assert.ok(typeof available !== "string")
    assert.deepEqual(available.choices.map(c => c.field), ["id", "name", "status"])
    assert.equal(available.choices[1]?.label, "姓名")
    assert.match(available.choices[1]!.hint, /建议设为必填/)
    assert.match(available.choices[2]!.hint, /有默认值/)
    source.preferences.access = { version: 3, tables: [{ name: "records", columns: [
        readableField("id"), readableField("name"),
    ] }] }
    const restricted = choices(source)
    assert.ok(typeof restricted !== "string")
    assert.deepEqual(restricted.choices.map(c => c.field), ["id", "name"])
})

test("reject incomplete metadata, non-writable tables and unreadable keys", () => {
    assert.equal(typeof choices({ ...schema, warnings: [{ code: "incomplete", message: "不完整" }] }), "string")
    const source = structuredClone(schema)
    source.tables[0]!.columns = source.tables[0]!.columns.filter(c => !c.generated)
    source.tables[0]!.partitioned = true
    assert.equal(typeof choices(source), "string")
    source.tables[0]!.partitioned = false
    source.preferences.access = { tables: [], version: 3 }
    assert.equal(typeof choices(source), "string")
    source.preferences.access = { version: 3, tables: [{ name: "records", columns: [readableField("name")] }] }
    assert.equal(typeof choices(source), "string")
})

test("reordering preserves field settings and leaves the original list untouched", () => {
    const fields = [{ field: "name", label: "姓名", required: true }, { field: "status", input: "textarea" as const }]
    assert.deepEqual(moveInsertField(fields, 1, -1), [fields[1], fields[0]])
    assert.deepEqual(moveInsertField(fields, 0, 1), [fields[1], fields[0]])
    assert.equal(moveInsertField(fields, 0, -1), fields)
    assert.equal(moveInsertField(fields, 1, 1), fields)
    assert.equal(fields[0]?.field, "name")
})
