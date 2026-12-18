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
const document = workspaceDocumentSchema.parse({
    version: 2, title: "登记", queries: [{ id: "q", table: "records", datasourceId: randomUUID(), fields: ["id", "name", "status", "computed"] }],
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
    const available = choices(source)
    assert.ok(typeof available !== "string")
    assert.deepEqual(available.choices.map(c => c.field), ["id", "name", "status"])
    assert.equal(available.choices[1]?.label, "姓名")
    assert.match(available.choices[1]!.hint, /建议设为必填/)
    assert.match(available.choices[2]!.hint, /有默认值/)
    source.preferences.access = { fieldDefault: "partial", tables: [{ name: "records", columns: [
        { name: "id", read: true, write: false }, { name: "name", read: true },
    ] }] }
    const restricted = choices(source)
    assert.ok(typeof restricted !== "string")
    assert.deepEqual(restricted.choices.map(c => c.field), ["name"])
})

test("reject incomplete metadata, non-writable tables and unreadable or masked keys", () => {
    assert.equal(typeof choices({ ...schema, warnings: [{ code: "incomplete", message: "不完整" }] }), "string")
    const source = structuredClone(schema)
    source.tables[0]!.partitioned = true
    assert.equal(typeof choices(source), "string")
    source.tables[0]!.partitioned = false
    source.preferences.access = { tables: [], tableDefault: "query" }
    assert.equal(typeof choices(source), "string")
    for (const rule of [{ read: false }, { mask: "full" as const }]) {
        source.preferences.access = { tables: [{ name: "records", columns: [{ name: "id", ...rule }] }] }
        assert.equal(typeof choices(source), "string")
    }
})

test("reordering preserves field settings and leaves the original list untouched", () => {
    const fields = [{ field: "name", label: "姓名", required: true }, { field: "status", input: "textarea" as const }]
    assert.deepEqual(moveInsertField(fields, 1, -1), [fields[1], fields[0]])
    assert.deepEqual(moveInsertField(fields, 0, 1), [fields[1], fields[0]])
    assert.equal(moveInsertField(fields, 0, -1), fields)
    assert.equal(moveInsertField(fields, 1, 1), fields)
    assert.equal(fields[0]?.field, "name")
})
