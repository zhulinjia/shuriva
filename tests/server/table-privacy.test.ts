import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { workspaceV2DocumentSchema } from "../../shared/schemas/workspace.js"
import { retainPrivateColumns } from "../../server/ai/table-presentation.js"
import { describeForModel } from "../../server/ai/candidates.js"
import { versionLayout } from "../../server/workspaces/version-preview.js"
import { losesTableSettings } from "../../src/app/community/workspaces/table-edit-review.js"

const original = workspaceV2DocumentSchema.parse({
    version: 2, title: "记录",
    queries: [{ id: "q", datasourceId: randomUUID(), table: "items", fields: ["x", "y", "z"] }],
    components: [{
        id: "t", type: "table", queryId: "q", title: "列表",
        views: [{ name: "private-view", columns: [{ field: "x", order: 0 }], options: { search: { fields: ["x"], value: "private-search" } } }],
        computed: [
            ...["x", "z"].map((source) => ({ field: "flag" + source, label: "判断", operation: "status",
                source, operator: "eq", value: "private-value", yes: "是", no: "否" })),
            { field: "both", label: "组合", operation: "concat", fields: ["x", "y"], separator: "ABC" },
        ],
        columns: [{ field: "x", hint: "private-hint", dictionary: [{ value: "private-id", label: "内容" }],
            rules: [{ when: [{ operator: "eq", value: "private-match" }], color: "green" }] }],
    }],
})

test("private view searches and display literals never enter model descriptions or version previews", () => {
    for (const doc of [describeForModel(original), versionLayout(original).document]) {
        assert.doesNotMatch(JSON.stringify(doc), /private-|ABC|flag[xz]/)
        assert.match(JSON.stringify(doc), /both/)
    }
    assert.match(JSON.stringify(original), /private-search/)
})

test("a proposal dropping one input retains other private settings and requires review of lost computed fields", () => {
    const proposal = workspaceV2DocumentSchema.parse(describeForModel(original))
    retainPrivateColumns(original, proposal)
    assert.equal(losesTableSettings(original, proposal), false)
    const smaller = workspaceV2DocumentSchema.parse(describeForModel(original))
    smaller.queries[0]!.fields = ["x", "y"]
    retainPrivateColumns(original, smaller)
    const table = workspaceV2DocumentSchema.parse(smaller).components[0]!
    assert.equal(table.type, "table")
    assert.deepEqual(table.computed?.map((entry) => entry.field).sort(), ["both", "flagx"])
    for (const token of ["ABC", "private-search", "private-value", "private-match", "private-hint", "private-id"]) {
        assert.ok(JSON.stringify(table).includes(token))
    }
    assert.equal(losesTableSettings(original, smaller), true)
    const different = workspaceV2DocumentSchema.parse(describeForModel(original))
    different.queries[0]!.datasourceId = randomUUID()
    retainPrivateColumns(original, different)
    assert.doesNotMatch(JSON.stringify(different), /private-|ABC/)
    assert.equal(losesTableSettings(original, different), true)
})

test("reusing the identifier of a private calculation requires explicit review", () => {
    const replacement = workspaceV2DocumentSchema.parse(describeForModel(original))
    const table = replacement.components[0]!
    assert.equal(table.type, "table")
    table.computed?.push({ field: "flagx", label: "合计", operation: "add", left: "x", right: "y" })
    retainPrivateColumns(original, replacement)
    assert.equal(losesTableSettings(original, replacement), true)
})
