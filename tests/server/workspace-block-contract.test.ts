import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { listWorkspaceCapabilities } from "../../server/ai/tools/list-workspace-capabilities.js"
import { storedWorkspaceDocumentSchema } from "../../shared/schemas/workspace-response.js"
import { countDisplayDefinitions } from "../../shared/count-displays/registry.js"
import { workspaceBlockCapabilities } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { tableColumnFormats } from "../../shared/schemas/workspace-blocks/table.js"
import { interactiveDocument, workspaceDocumentSchema, workspaceProposalSchema } from "../../shared/schemas/workspace.js"

test("component discovery describes exactly the block types supported by proposals and interactive workspaces", () => {
    const context = { sources: [], getDataset: () => undefined }
    const result = listWorkspaceCapabilities.execute({ category: "component" }, context)
    assert.ok(result.ok && "capabilities" in result.data)
    assert.deepEqual(result.data.capabilities, { component: workspaceBlockCapabilities })
    for (const schema of [workspaceProposalSchema, interactiveDocument]) {
        const types = schema.shape.components.element.options.map((block) => block.shape.type.value)
        assert.deepEqual(types.sort(), Object.keys(workspaceBlockCapabilities).sort())
    }
    for (const format of tableColumnFormats) assert.ok(workspaceBlockCapabilities.table.includes(format))
    assert.deepEqual(
        workspaceBlockCapabilities.count.displays,
        countDisplayDefinitions.map(({ type, description }) => ({ type, description })),
    )
})

test("only the current workspace format can be submitted or read from storage", () => {
    const query = {
        id: "q",
        datasourceId: randomUUID(),
        table: "records",
        fields: ["id"],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT id FROM records",
        identity: "id",
    }
    const table = { type: "table", title: "记录", id: "t", queryId: query.id }
    const legacy = { title: table.title, version: 1, queries: [query], components: [table] }
    for (const schema of [storedWorkspaceDocumentSchema, workspaceDocumentSchema, workspaceProposalSchema]) {
        assert.equal(schema.safeParse(legacy).success, false)
    }
    const components = [{ ...table, columns: [{ field: "id", label: "编号" }] }]
    assert.equal(workspaceDocumentSchema.safeParse({ ...legacy, components }).success, false)
    const current = { ...legacy, version: 2, components }
    assert.deepEqual(workspaceProposalSchema.parse(current), workspaceDocumentSchema.parse(current))
    const unbound = [{ ...table, columns: [{ field: "absent", format: "plain" }] }]
    assert.equal(workspaceDocumentSchema.safeParse({ ...current, components: unbound }).success, false)
})

test("AI proposals accept relation references only and persisted tables require a resolved binding", () => {
    const datasourceId = randomUUID()
    const parent = { type: "table", title: "主表", id: "p", queryId: "parent" }
    const reference = { componentId: parent.id, relationId: randomUUID() }
    const binding = { ...reference, keyField: "id", childField: "parent_id", keyType: "integer", mappingFingerprint: "a".repeat(43) }
    const document = (rowsFrom: typeof reference) => ({
        title: "关联列表",
        version: 2,
        queries: ["parent", "child"].map(id => ({ id, datasourceId, table: id, fields: ["id"], identity: "id",
            operation: { id: "data.query", version: 2 }, sql: "SELECT id FROM " + id })),
        components: [parent, { type: "table", title: "子表", id: "c", queryId: "child", rowsFrom }],
    })
    assert.equal(workspaceProposalSchema.safeParse(document(reference)).success, true)
    assert.equal(workspaceProposalSchema.safeParse(document(binding)).success, false)
    for (const schema of [workspaceDocumentSchema, storedWorkspaceDocumentSchema]) {
        assert.equal(schema.safeParse(document(reference)).success, false)
        assert.equal(schema.safeParse(document(binding)).success, true)
    }
})
