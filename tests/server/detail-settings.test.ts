import { nativeQuery, testAccess } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { detailEntries, detailIdentity, detailSections } from "../../src/app/community/workspaces/detail-settings.js"
import { manageComponent } from "../../src/app/community/workspaces/component-management.js"

const source = randomUUID()
const doc = workspaceDocumentSchema.parse({
    version: 2, title: "表", queries: [nativeQuery(source, "SELECT id, name, cost FROM records WHERE id > :after", "records", ["id", "name", "cost"],
        { identity: "id", parameters: { after: 2 } })],
    components: [{ type: "table", id: "t", title: "表", queryId: "q", columns: [
        { field: "name", label: "姓名" }, { field: "cost", label: "金额（元）" },
    ] }],
})
const query = doc.queries[0]!

test("detail setup requires an authorized, projected single key", () => {
    const schema: DatasourceSchema = {
        preferences: emptyDatasourcePreferences(), warnings: [], tables: [{ name: "records", kind: "table",
            columns: [{ name: "id", type: "int", primaryKeyPosition: 1, nullable: false }], relations: [] }],
    }
    schema.preferences.access = testAccess(schema.tables)
    assert.equal(detailIdentity(schema, query), "id")
    assert.equal(detailIdentity(schema, { ...query, fields: ["name"] }), undefined)
    schema.preferences.access = { version: 3, tables: [] }
    assert.equal(detailIdentity(schema, query), undefined)
    schema.preferences.access = testAccess(schema.tables)
    schema.tables[0]!.columns.push({ name: "name", type: "text", primaryKeyPosition: 2 })
    assert.equal(detailIdentity(schema, query), undefined)
})

test("grouping preserves the parent query, explicit fields and a single owner", () => {
    const block = doc.components[0]!
    assert.ok(block.type === "table")
    const entries = detailEntries(block, query)
    assert.equal(entries[1]!.label, "姓名")
    entries[1]!.group = " 资料 "
    const result = detailSections(entries)
    assert.ok(result.success)
    const change = { action: "sections" as const, keyField: "id", sections: result.data }
    const draft = manageComponent(doc, "t", change)
    const child = draft.components[1]!
    assert.ok(child.type === "detail")
    assert.deepEqual(child.rowFrom, { componentId: "t", keyField: "id" })
    assert.equal(child.queryId, query.id)
    assert.equal(child.sections?.[1]?.title, "资料")
    assert.equal(detailEntries(child, query).find(item => item.field === "cost")?.label, entries[2]!.label)
    const subset = { ...child, sections: [{ title: "资料", fields: [{ field: "name" }] }] }
    assert.deepEqual(detailEntries(subset, query).map(entry => entry.field), ["name"])
    assert.deepEqual(draft.components[0], block)
    assert.deepEqual(draft.queries, doc.queries)
    assert.equal(doc.components.length, 1)
    assert.throws(() => manageComponent(draft, "t", change))
})
