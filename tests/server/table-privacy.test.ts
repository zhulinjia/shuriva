import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { workspaceV2DocumentSchema } from "../../shared/schemas/workspace.js"
import { retainPrivateColumns } from "../../server/ai/table-presentation.js"
import { describeForModel } from "../../server/ai/candidates.js"
import { storedWorkspaceDocumentSchema } from "../../server/workspaces/schemas/stored-document.js"
import { versionLayout } from "../../server/workspaces/version-preview.js"
import { losesTableSettings } from "../../src/app/community/workspaces/table-edit-review.js"

const original = workspaceV2DocumentSchema.parse({
    version: 2, title: "记录",
    queries: [{ id: "q", datasourceId: randomUUID(), table: "items", fields: ["x", "y", "z"] }],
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

test("removing an unrelated field preserves the view and private formatting on the same source", () => {
    const proposal = workspaceV2DocumentSchema.parse(describeForModel(original))
    retainPrivateColumns(original, proposal)
    assert.equal(losesTableSettings(original, proposal), false)
    const smaller = workspaceV2DocumentSchema.parse(describeForModel(original))
    smaller.queries[0]!.fields = ["x", "y"]
    retainPrivateColumns(original, smaller)
    const table = workspaceV2DocumentSchema.parse(smaller).components[0]!
    assert.equal(table.type, "table")
    for (const token of ["private-search", "private-match", "private-hint", "private-id"]) {
        assert.ok(JSON.stringify(table).includes(token))
    }
    assert.equal(losesTableSettings(original, smaller), false)
    const different = workspaceV2DocumentSchema.parse(describeForModel(original))
    different.queries[0]!.datasourceId = randomUUID()
    retainPrivateColumns(original, different)
    assert.doesNotMatch(JSON.stringify(different), /private-/)
    assert.equal(losesTableSettings(original, different), true)
})

test("losing a field used in a saved search still requires review", () => {
    const replacement = workspaceV2DocumentSchema.parse(describeForModel(original))
    replacement.queries[0]!.fields = ["y", "z"]
    retainPrivateColumns(original, replacement)
    assert.equal(losesTableSettings(original, replacement), true)
})

test("discard private status expressions and their labels before exposing historical layouts", () => {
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
    const restored = storedWorkspaceDocumentSchema.parse(stored)
    assert.deepEqual(restored, original)
    for (const doc of [describeForModel(restored), versionLayout(restored).document]) {
        assert.doesNotMatch(JSON.stringify(doc), /private-|flag/)
    }
    assert.ok(stored.components[0]!.computed.length)
})
