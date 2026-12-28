import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { retainPrivateColumns } from "../../server/ai/table-presentation.js"
import { describeForModel } from "../../server/ai/candidate-editor.js"
import { storedWorkspaceDocumentSchema } from "../../shared/schemas/workspace-response.js"
import { versionLayout } from "../../server/workspaces/version-preview.js"
import { losesTableSettings } from "../../src/app/community/workspaces/table-edit-review.js"

const original = workspaceDocumentSchema.parse({
    version: 2, title: "记录",
    queries: [{
        id: "q",
        datasourceId: randomUUID(),
        table: "items",
        fields: ["x", "y", "z"],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT x, y, z FROM items",
    }],
    components: [{
        id: "t", type: "table", queryId: "q", title: "列表",
        views: [{ name: "private-view", columns: [{ field: "x", order: 0 }], options: { search: { fields: ["x"], value: "private-search" } } }],
        columns: [{ field: "x", hint: "private-hint", dictionary: [{ value: "private-id", label: "内容" }],
            rules: [{ when: [{ operator: "eq", value: "private-match" }], color: "green" }] }],
    }],
})

test("private view searches and display literals never enter model descriptions or version previews", () => {
    for (const doc of [describeForModel(original), versionLayout(original).document]) {
        assert.doesNotMatch(JSON.stringify(doc), /private-/)
    }
    assert.match(JSON.stringify(original), /private-search/)
})

function rebind(fields = original.queries[0]!.fields) {
    const context = describeForModel(original)
    // The visible SQL belongs to the authorized definition, unlike private view and formatting values.
    assert.equal(context.queries[0]?.sql, original.queries[0]?.sql)
    assert.doesNotMatch(JSON.stringify(context), /private-/)
    return workspaceDocumentSchema.parse({ ...context, queries: [{ ...original.queries[0], fields,
        sql: "SELECT " + fields.join(", ") + " FROM items" }] })
}

test("only unchanged bindings retain private views and formatting", () => {
    const proposal = rebind()
    retainPrivateColumns(original, proposal)
    assert.equal(losesTableSettings(original, proposal), false)
    const smaller = rebind(["x", "y"])
    retainPrivateColumns(original, smaller)
    const table = workspaceDocumentSchema.parse(smaller).components[0]!
    assert.equal(table.type, "table")
    assert.doesNotMatch(JSON.stringify(table), /private-/)
    assert.equal(losesTableSettings(original, smaller), true)
    const different = rebind()
    different.queries[0]!.datasourceId = randomUUID()
    retainPrivateColumns(original, different)
    assert.doesNotMatch(JSON.stringify(different), /private-/)
    assert.equal(losesTableSettings(original, different), true)
})

test("losing a field used in a saved search still requires review", () => {
    const replacement = rebind(["y", "z"])
    retainPrivateColumns(original, replacement)
    assert.equal(losesTableSettings(original, replacement), true)
})

test("reject retired expressions and their private labels when reading stored layouts", () => {
    const table = original.components[0]!
    assert.equal(table.type, "table")
    const stored = {
        ...original,
        components: [{
            ...table,
            computed: [{ field: "flag", label: "private-label", operation: "status", source: "x", operator: "eq",
                value: "private-value", yes: "yes", no: "no" }],
            columns: [...table.columns!, { field: "flag", label: "private-header" }],
        }],
    }
    assert.equal(storedWorkspaceDocumentSchema.safeParse(stored).success, false)
    assert.equal(storedWorkspaceDocumentSchema.safeParse({
        ...original, components: [{ ...table, computed: stored.components[0]!.computed }],
    }).success, false)
})
