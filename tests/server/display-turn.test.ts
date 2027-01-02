import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const datasourceId = randomUUID()
const parameters = { p0: "defined-filter" }
const table = { id: "people", type: "table", queryId: "q", title: "人员" }
const email = { field: "email", label: "邮箱", width: 190, hint: "private-hint" }
const original = workspaceDocumentSchema.parse({
    version: 3, title: "列表",
    queries: [{
        id: "q",
        datasourceId,
        table: "users",
        fields: ["id", "email", "nickname", "internal"],
        filters: [],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT id, email, nickname, internal FROM users WHERE nickname = :p0",
        parameters,
    }],
    components: [
        { ...table, columns: [email, { field: "internal", hidden: true }] },
        { ...table, id: "sibling", title: "另一张表" },
        { type: "count", id: "count", queryId: "q", title: "人数",
            filters: [{ field: "nickname", operator: "eq", value: "private-filter" }] },
    ],
})
const source = {
    getPublic: () => ({ id: datasourceId, name: "测试", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
    describe: async () => fixtureSchema({
        warnings: [],
        tables: [{ name: "users", columns: ["id", "email", "nickname", "internal", "unprojected"].map((name) =>
            ({ name, type: name === "id" ? "INTEGER" : "TEXT" })) }],
    }),
}
test("a record copy mixed with a setting can be replanned as a reviewed independent step", async () => {
    const copy = { type: "component.copy", componentId: table.id }
    const setting = { type:"component.update",componentId:table.id,changes:{form:null} }
    let plans = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(context) {
            if (++plans === 1) return toolCall("propose_workspace", { operations: [copy, setting] })
            assert.partialDeepStrictEqual(context, { validation: [{ tool: "propose_workspace", code: "invalid_input",
                path: ["operations"] }] })
            return toolCall("propose_workspace", { operations: [copy] })
        },
    }))
    const blocks = await assistant.turn(assistantInput({ current: original, instruction: "复制表格并调整编辑设置",
        datasourceIds: [datasourceId] }), turnOptions)
    assert.equal(plans, 2)
    const result = blocks.find(b => b.kind === "draft")
    assert.ok(result?.reuse?.kind === "copy")
    const cloned = result.document.components.find(c => c.id === result.reuse?.targetId)
    assert.ok(cloned?.type === "table" && !cloned.form && cloned.queryId !== table.queryId)
    assert.deepEqual(result.document.components[0], original.components[0])
})
