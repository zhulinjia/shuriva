import assert from "node:assert/strict"
import test from "node:test"
import { sourceAccessSchema } from "../../shared/schemas/source-access.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { fieldContext, selectColumns, selectTables } from "../../src/app/community/datasources/field-permission-model.js"
import { allowField, effectiveAccess, policyTable, validationAccess } from "../../server/datasources/access-policy.js"

const id = { name: "id", type: "integer" }
const label = { name: "label", type: "text" }
const records = { name: "records", kind: "table" as const, columns: [id, label] }
const empty = emptyDatasourcePreferences().access

test("permission inputs reject missing versions, duplicate names and retired options at every level", () => {
    const column = { name: "id", allowAiValues: false, permissionOrigin: "auto" }
    const table = { name: "records", columns: [column] }
    const access = { version: 3, tables: [table] }
    assert.deepEqual(sourceAccessSchema.parse(access), access)
    const invalid = [
        undefined, { tables: [table] }, { ...access, version: 1 }, { ...access, version: 2 },
        { version: 2, tables: [{ name: "records", columns: [{ name: "id", ai: true }] }] },
        ...[{ name: "id", ai: false }, { name: "id", allowAiValues: true }, { name: "id", permissionOrigin: "auto" },
            { ...column, permissionOrigin: "model" }, { ...column, ai: true }, { ...column, analysis: { sensitivity: "normal" } },
        ].map(field => ({ ...access, tables: [{ ...table, columns: [field] }] })),
        { ...access, tables: [table, table] }, { ...access, fieldDefault: "full" },
        { ...access, tables: [{ ...table, columns: [column, column] }] },
        ...[{ row: { field: "id", value: 1 } }, { read: true }, { profile: true }].map(extra =>
            ({ ...access, tables: [{ ...table, ...extra }] })),
        ...[{ mask: "full" }, { aggregate: true }, { read: true }, { filter: true }, { write: true }, { export: true }].map(extra =>
            ({ ...access, tables: [{ ...table, columns: [{ ...column, ...extra }] }] })),
    ]
    for (const value of invalid) assert.equal(sourceAccessSchema.safeParse(value).success, false)
})

test("read grants expose structure and revocation also removes AI value access", () => {
    const selected = selectTables(empty, [records], true)
    const visible = selectColumns(selected, records.name, ["label"], "values", true)
    assert.equal(fieldContext(records, { access: selected }, false).inspect(label).allowAiValues, false)
    assert.deepEqual(fieldContext(records, { access: visible }, false).inspect(label), { readable: true, allowAiValues: true })
    const projected = validationAccess(visible, [records])
    assert.deepEqual(projected.tables[0]?.columns, [
        { name: "id", allowAiValues: false, permissionOrigin: "user" },
        { name: "label", allowAiValues: true, permissionOrigin: "user" },
    ])
    const removed = selectColumns(visible, records.name, ["label"], "read", false)
    const attempt = selectColumns(removed, records.name, ["label"], "values", true)
    assert.deepEqual(attempt, removed)
    assert.throws(() => allowField(policyTable(removed, records.name), "label"), { code: "forbidden" })
    const restored = selectColumns(removed, records.name, ["label"], "read", true)
    assert.deepEqual(fieldContext(records, { access: restored }, false).inspect(label), { readable: true, allowAiValues: false })
    assert.deepEqual(fieldContext(records, { access: visible }, true).inspect(label), { readable: false, allowAiValues: false })
    assert.deepEqual(selectTables(visible, [records], false), empty)
})

test("new objects never inherit read grants and a missing column invalidates stale selections", () => {
    const selected = selectTables(empty, [records], true)
    const extra = { name: "cost", type: "integer", generated: true }
    const changed = { ...records, columns: [...records.columns, extra] }
    const newTable = { ...records, name: "additional" }
    const access = effectiveAccess(selected, [changed, newTable])
    assert.throws(() => policyTable(access, newTable.name))
    assert.throws(() => allowField(policyTable(access, records.name), extra.name))
    assert.equal(fieldContext(changed, { access }, false).inspect(extra).readable, false)
    for (const table of [{ ...records, columns: [id] }, { ...records, partitioned: true }, { ...records, kind: "unknown" as const }]) {
        assert.throws(() => effectiveAccess(access, [table]), { code: "forbidden" })
    }
})
