import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { resolveQueryTable } from "../../server/datasources/query-binding.js"
import { getWorkspaceComponentBinding } from "../../server/workspaces/component-binding.js"
import { tableFilterOptions } from "../../server/workspaces/filter-options.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { workspaceQueryPageSchema } from "../../shared/schemas/workspace-results.js"
import { outputFilterOptions, pageControlLabels, tableControlLabels } from "../../src/components/workspace-blocks/shared/control-values.js"
import { nativeQuery, testAccess } from "../fixtures/native-query.js"

const values = ["new", "done"]
const tables = [{ name: "items", kind: "table" as const, columns: [
    { name: "status", type: "enum", enumValues: values }, { name: "code", type: "varchar(20)" },
] }]
const access = testAccess(tables)
const control = { operator: "eq", valueType: "text", field: "status", label: "阶段" }

function bind(columns: string, fields: string[], local = true) {
    const query = nativeQuery(randomUUID(), "SELECT " + columns + " FROM items", "items", fields, { inputs: ["status"] })
    const document = workspaceDocumentSchema.parse({
        version: 3, title: "展示", queries: [query],
        components: [{
            id: "list", type: "table", queryId: query.id, title: "列表",
            ...(local && { controls: [{ ...control, id: "local" }] }),
            pageFilters: [{ ...control, id: "page" }],
        }],
    })
    const binding = getWorkspaceComponentBinding(document, "list")
    const table = binding.component
    assert.ok(table.type === "table")
    const projection = resolveQueryTable(query, tables, "mysql", [], "", access)
    const options = tableFilterOptions(binding, projection, access, "mysql")
    const { filterOptions } = workspaceQueryPageSchema.parse({ rows: [], filterOptions: options, hasMore: false })
    const rows = [Object.fromEntries(fields.map(field => [field, "new"]))]
    const page = new Map(fields.map(field => [field, [{ kind: "text" as const, value: field + "译名" }]]))
    const labels = tableControlLabels(table.controls, query, filterOptions, rows, page)
    const controls = tableControlLabels(table.pageFilters, query, filterOptions, rows, page)
    const shared = pageControlLabels(document, undefined, new Map([[table.id, controls]]))
    const advanced = outputFilterOptions(query, filterOptions)
    return { query, table, document, binding, projection, options, labels, shared, advanced }
}

test("pre-projection controls use a verified direct output, including same-name projections", () => {
    const { query, table, document, labels, shared, advanced } = bind("status", ["status"])
    assert.equal(labels.get("local")?.get("new"), "status译名")
    assert.equal(shared.get("page")?.get("new"), "status译名")
    assert.deepEqual(advanced.get("status")?.values, values)
    assert.equal(tableControlLabels(table.controls, query, undefined, [], new Map()).size, 0)
    assert.equal(pageControlLabels(document, undefined, new Map()).size, 0)
})

test("verified aliases and enum choices do not spill onto a shadowing output", () => {
    const { labels, shared, advanced } = bind("status AS phase, code AS status", ["phase", "status"])
    assert.equal(labels.get("local")?.get("new"), "phase译名")
    assert.equal(shared.get("page")?.get("new"), "phase译名")
    assert.deepEqual(advanced.get("phase")?.values, values)
    assert.equal(advanced.get("status")?.values, undefined)
    assert.equal(advanced.get("status")?.equalityOnly, undefined)
    const pageOnly = bind("status AS phase", ["phase"], false)
    assert.equal(pageOnly.shared.get("page")?.get("new"), "phase译名")
    assert.ok(pageOnly.options.every(o => !o.values))
})

test("ambiguous, unrelated or denied outputs cannot supply labels for an input", () => {
    for (const { shared, labels } of [
        bind("status, status AS phase", ["status", "phase"]),
        bind("code AS status", ["status"]),
    ]) {
        assert.equal(shared.size, 0)
        assert.equal(labels.size, 0)
    }
    const { binding, projection } = bind("status, code", ["status", "code"])
    const narrowed = testAccess([{ name: "items", columns: [{ name: "status" }] }])
    assert.ok(tableFilterOptions(binding, projection, narrowed, "mysql").every(o => !o.outputField))
    assert.throws(() => tableFilterOptions(binding, projection, { version: 3, tables: [] }, "mysql"))
})
