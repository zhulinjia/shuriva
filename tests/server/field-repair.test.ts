import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { inspectFields, mapFields } from "../../server/workspaces/field-repair.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { documentFor } from "./fixture.js"

const first = randomUUID()
const second = randomUUID()
const mapping = { table: "records", from: "name", to: "full_name" }
const schema: DatasourceSchema = {
    preferences: { ...emptyDatasourcePreferences(),
        access: { tables: [{ name: "records", columns: [{ name: "secret", ai: false }, { name: "masked", mask: "full" }] }] } },
    tables: [{ name: "records", kind: "table", columns: [
        { name: "id", type: "INTEGER", primaryKeyPosition: 1 },
        ...["status", "full_name", "secret", "masked", ...Array.from({ length: 30 }, (_, i) => "f" + i)]
            .map(name => ({ name, type: "TEXT" })),
    ] }], warnings: [],
}

function sharedTable() {
    const base = documentFor(first)
    return workspaceDocumentSchema.parse({ ...base, queries: [
        { ...base.queries[0], orderBy: { field: "name", direction: "asc" },
            filters: [{ field: "name", operator: "eq", value: "name" }] },
        { ...documentFor(second).queries[0], id: "other" },
    ], components: [
        { ...base.components[0], columns: [{ field: "name", label: "name" }], recordView: { kind: "list", titleField: "name" },
            controls: [{ id: "name", field: "name", label: "name", valueType: "text", operator: "eq" }] },
        { ...base.components[0], id: "shared" }, { ...base.components[0], id: "external", queryId: "other" },
    ] })
}

test("field remapping changes bindings once per query, preserving literals and the other source", () => {
    const original = sharedTable()
    const snapshot = structuredClone(original)
    const { document, changes } = mapFields(original, first, schema, "sqlite", [mapping])
    assert.deepEqual(original, snapshot)
    assert.deepEqual(changes.map(item => item.componentId), ["table", "shared"])
    const [query, other] = document.queries
    assert.deepEqual(other, original.queries[1])
    assert.equal(query?.orderBy?.field, "full_name")
    assert.deepEqual(query?.filters, [{ field: "full_name", operator: "eq", value: "name" }])
    const table = document.components[0]
    assert.ok(table?.type === "table")
    assert.deepEqual(table.columns, [{ field: "full_name", label: "name" }])
    assert.deepEqual(table.recordView, { kind: "list", titleField: "full_name" })
    assert.equal(table.controls?.[0]?.id, "name")
    assert.equal(table.controls?.[0]?.field, "full_name")
    assert.deepEqual(inspectFields(document, first, schema, "sqlite"), [])
})

test("a removed protected field still identifies its consumers but never offers or applies a mapping", () => {
    const original = sharedTable()
    const changed = structuredClone(schema)
    changed.preferences.access = { tables: [{ name: "records", columns: [{ name: "name", export: false }] }] }
    const issues = inspectFields(original, first, changed, "sqlite")
    assert.deepEqual(issues.map(i => i.componentId), ["table", "shared"])
    assert.ok(issues.every(i => i.field === "name" && !i.choices && i.reason.includes("权限")))
    assert.doesNotMatch(JSON.stringify(issues), /full_name|secret|masked/)
    assert.throws(() => mapFields(original, first, changed, "sqlite", [mapping]), { code: "forbidden" })
})

test("a wide table permits exact targets beyond the suggestions but rejects unauthorized, duplicate or stale mappings", () => {
    const document = sharedTable()
    const [issue] = inspectFields(document, first, schema, "sqlite")
    assert.equal(issue?.choices?.length, 20)
    assert.equal(issue.choices[0], "full_name")
    assert.ok(!issue.choices.includes("f29"))
    assert.equal(mapFields(document, first, schema, "sqlite", [{ ...mapping, to: "f29" }]).changes.length, 2)
    for (const to of ["status", "masked", "secret", "missing"]) {
        assert.throws(() => mapFields(document, first, schema, "sqlite", [{ ...mapping, to }]))
    }
    const warnings = [{ code: "columns_truncated", message: "incomplete" }]
    assert.throws(() => mapFields(document, first, { ...schema, warnings }, "sqlite", [mapping]))
    const [item] = document.components
    assert.ok(item?.type === "table")
    item.form = { keyField: "id", fields: [{ field: "name", label: "姓名" }], operations: ["insert"] }
    assert.throws(() => mapFields(document, first, schema, "sqlite", [mapping]))
})

test("standalone API actions and saved statements are checked without executing or disclosing them", () => {
    const apiActions = [{ id: "send", datasourceId: first, operationId: "approve", revision: "a".repeat(64) }]
    const api = workspaceDocumentSchema.parse({ version: 2, title: "接口操作", queries: [], components: [], apiActions })
    assert.match(inspectFields(api, first, schema, "rest")[0]!.reason, /重新绑定/)
    const sql = workspaceDocumentSchema.parse({ ...documentFor(first), sqlActions: [
        { id: randomUUID(), title: "核对", datasourceId: first, sql: "UPDATE records SET status='private-value'" },
    ] })
    const issues = inspectFields(sql, first, schema, "sqlite")
    assert.ok(issues.some(i => i.table === "SQL 操作" && !i.choices))
    assert.doesNotMatch(JSON.stringify(issues), /private-value|UPDATE records/)
})

test("statistical input changes preserve output aliases and presentation labels", () => {
    const document = workspaceDocumentSchema.parse({ ...documentFor(first),
        queries: [{ id: "q", table: "records", datasourceId: first, groupBy: ["name"], fields: ["name", "total"],
            aggregates: [{ fn: "count", field: "name", as: "total" }] }],
        components: [{ id: "chart", queryId: "q", type: "chart", title: "name", chartType: "bar",
            xField: "name", yField: "total", fieldLabels: [{ field: "name", label: "name" }] }],
    })
    const result = mapFields(document, first, schema, "sqlite", [mapping]).document
    const chart = result.components[0]
    assert.ok(chart?.type === "chart")
    assert.deepEqual(chart.fieldLabels, [{ field: "full_name", label: "name" }])
    assert.equal(chart.xField, "full_name")
    assert.equal(chart.yField, "total")
    assert.deepEqual(result.queries[0]?.aggregates, [{ fn: "count", field: "full_name", as: "total" }])
    assert.deepEqual(result.queries[0]?.groupBy, ["full_name"])
})
