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
    version: 2, title: "列表",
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
    const copy = { kind: "copy", targetId: table.id }
    const setting = { kind: "update", targetId: table.id, aspect: "form" }
    for (const allOrNothing of [false, true]) {
        let plans = 0
        let reviews = 0
        const assistant = new WorkspaceAssistant(source, () => ({
            async planEdit(context) {
                if (++plans === 1) return toolCall("plan_workspace", { actions: [copy, setting],
                    delivery: { goal: "edit", review: true, allOrNothing, requirements: [
                        { requirement: "复制表格" }, { requirement: "修改副本设置" },
                    ] } })
                assert.partialDeepStrictEqual(context, { validation: [{ tool: "plan_workspace", code: "edit_constraint",
                    path: ["actions"] }], delivery: { goal: "edit", allOrNothing } })
                return toolCall("plan_workspace", { actions: [copy],
                    targets: [{ taskId: "t1", kind: "copy", componentId: table.id, sourceId: table.id }] })
            },
            async request(context, options) {
                if (options.finishMode === "explanation") {
                    assert.ok(allOrNothing)
                    assert.partialDeepStrictEqual(context, { withheld: { allOrNothing, unverified: 1 } })
                    assert.doesNotMatch(JSON.stringify(context), /private-|defined-filter|新标题/)
                    return { kind: "finish", blocks: [{ kind: "explanation", text: "尚有一项未通过核实，按要求没有交付部分结果。" }] }
                }
                const { expected } = context as { expected: { possibleRefs: string[] }[] }
                reviews++
                assert.equal(expected[0]?.possibleRefs.length, 1)
                assert.equal(expected[1]?.possibleRefs.length, 0)
                return toolCall("review_delivery", { decision: "deliver", items: [
                    { taskId: "t1", status: "completed", refs: expected[0]?.possibleRefs },
                    { taskId: "t2", status: "blocked", reason: "副本没有编辑入口", suggestion: "核实可编辑字段后配置入口" },
                ] })
            },
        }))
        const blocks = await assistant.turn(assistantInput({ current: original, instruction: "复制表格并调整编辑设置",
            datasourceIds: [datasourceId] }), turnOptions)
        assert.equal(plans, 2)
        assert.equal(reviews, 1)
        const result = blocks.find(b => b.kind === "draft")
        if (allOrNothing) {
            assert.equal(result, undefined)
            assert.partialDeepStrictEqual(blocks, [{ kind: "text", modelText: true, blocked: "validation" }])
        } else {
            assert.ok(result?.reuse?.kind === "copy")
            const cloned = result.document.components.find(c => c.id === result.reuse?.targetId)
            assert.ok(cloned?.type === "table" && !cloned.form && cloned.queryId !== table.queryId)
            assert.deepEqual(result.document.components[0], original.components[0])
        }
    }
})
