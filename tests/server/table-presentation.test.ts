import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { workspaceV2DocumentSchema } from "../../shared/schemas/workspace.js"
import { columnChanges } from "../../shared/table-presentation.js"
import { prepareWorkspaceEdit } from "../../server/ai/workspace-edit.js"
import { componentReadKey } from "../../src/app/community/workspaces/runtime/workspace-filter-state.js"

const original = workspaceV2DocumentSchema.parse({
    version: 2, title: "记录",
    queries: [{ id: "q", datasourceId: randomUUID(), table: "items", fields: ["id", "name"] }],
    components: [{ id: "t", type: "table", queryId: "q", title: "列表", columns: [{ field: "name", label: "姓名" }] }],
})
function appearance(columns: unknown[]) {
    return prepareWorkspaceEdit(original, { operations: [{ type: "table.columns", componentId: "t", columns }] })?.document
}

test("column settings merge without changing the query identity, input document or hidden field binding", () => {
    const settings = { field: "name", width: 136, align: "center", group: "基本信息", order: 0, wrap: true, pin: "left" }
    const updated = workspaceV2DocumentSchema.parse(appearance([settings, { field: "id", hidden: true }]))
    assert.deepEqual(updated.queries, original.queries)
    assert.equal(componentReadKey(updated, "t"), componentReadKey(original, "t"))
    assert.deepEqual(updated.components[0], { ...original.components[0], columns: [{ ...settings, label: "姓名" }, { field: "id", hidden: true }] })
    assert.deepEqual(columnChanges({ field: "id", hidden: true }, { field: "id", width: 128 }), ["显示列", "调整列宽"])
    assert.equal(JSON.stringify(original).includes("width"), false)
})
test("layout cannot hide every column, reference an unprojected field or inject style and event handlers", () => {
    for (const settings of [{ width: 10 }, { width: 801 }, { order: -1 }, { pin: "start" }, { hint: "x".repeat(241) },
        { style: "color:red" }, { hidden: "true" }, { onClick: "x" }, {}]) {
        assert.equal(appearance([{ field: "id", ...settings }]), undefined)
    }
    assert.equal(workspaceV2DocumentSchema.safeParse(appearance([{ field: "secret", hidden: true }])).success, false)
    assert.equal(workspaceV2DocumentSchema.safeParse(appearance([{ field: "name", hidden: true }, { field: "id", hidden: true }])).success, false)
})
