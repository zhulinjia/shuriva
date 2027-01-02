import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { assistantTurnSchema } from "../../shared/schemas/assistant-turn.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { ServiceError } from "../../server/errors.js"
import { fixturePrepareRead, fixtureSchema, assertClarification, assistantInput, finishDraft, toolCall, turnOptions, type MockContext, proposalDocument } from "../fixtures/assistant-input.js"

const id = randomUUID()
const table = "源_" + randomUUID()
const field = "结构_" + randomUUID()
const task = { instruction: "对照说明，再帮我做一个可筛选的列表", datasourceIds: [id] }
const source = {
    getPublic: () => ({ id, engine: "sqlite" as const, name: "虚构来源" }),
    describe: async () => fixtureSchema({
        tables: [{ name: table, columns: [{ name: field, type: "TEXT" }] }],
        warnings: [],
    }),
    prepareRead: fixturePrepareRead,
    isScopeCurrent: () => true,
}
const document = {
    version: 3, title: "演示", queries: [{ id: "q", datasourceId: id, sql: `SELECT "${field}" FROM "${table}"` }],
    components: [{ type: "table", id: "view", title: "示例", queryId: "q",
        controls: [{ id: "filter", field, label: "检索", operator: "eq" }] }],
}
const inspect = toolCall("describe_dataset", { sourceId: id, tableName: table })
const propose = toolCall("propose_workspace", { create: proposalDocument(document) })

test("the first directory is scoped to authorized tables, without columns or a biased subset for large catalogs", async () => {
    for (const size of [2, 64, 65, 1200]) {
        const tables = Array.from({ length: size }, (_, i) => ({
            name: "entity_" + i, columns: [{ name: field, type: "TEXT" }], description: "说明".repeat(90),
        }))
        const schema = fixtureSchema({ tables, warnings: [] })
        tables.push({ name: "never_exposed", columns: [{ name: "private", type: "TEXT" }], description: "private" })
        const assistant = new WorkspaceAssistant({ ...source, describe: async () => schema }, () => ({
            async request(context, { tools }) {
                assert.ok(tools.list_datasets && tools.describe_dataset && tools.list_workspace_capabilities)
                const { directory } = context as { directory?: { sourceId: string; tables: { tableName: string }[] }[] }
                assert.equal(directory?.[0]?.tables.length, size === 1200 ? undefined : size)
                if (directory) {
                    assert.equal(directory[0]!.sourceId, id)
                    assert.ok(directory[0]!.tables.every((item, i) => item.tableName === tables[i]?.name))
                }
                const wire = JSON.stringify(context)
                assert.ok(!wire.includes(field) && !wire.includes("never_exposed"))
                return { kind: "finish", blocks: [{ kind: "question", text: "请选择范围。" }] }
            },
        }))
        assertClarification(await assistant.turn(assistantInput(task), turnOptions))
    }
})

test("one turn composes tool evidence, text and a validated v3 preview for an unfamiliar schema", async () => {
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(context) {
            const { results } = context as MockContext
            const wire = JSON.stringify(context)
            assert.ok(wire.includes(table))
            assert.equal(Object.hasOwn(context as object, "directory"), !results.length)
            assert.equal(wire.includes(field), results.length >= 2)
            if (!results.length) return toolCall("list_datasets", {})
            if (results.length === 1) return inspect
            if (results.length === 2) return toolCall("propose_workspace", { create: proposalDocument(document), followUp: true })
            return { kind: "finish", blocks: [
                { kind: "text", text: "字段为文本。", refs: ["r2"] }, { kind: "evidence", ref: "r2" },
                { kind: "draft", ref: "r3" },
            ] }
        },
    }))
    const blocks = await assistant.turn(assistantInput(task), turnOptions)
    assert.deepEqual(blocks.map(({ kind }) => kind), ["text", "evidence", "draft"])
    const evidence = blocks[1]
    assert.ok(evidence?.kind === "evidence")
    assert.equal(evidence.rows[0]?.cells[0], field)
    assert.ok(blocks[2]?.kind === "draft" && blocks[2].document.queries[0]?.table === table)
})

test("empty scope stops all instructions before model selection or source access", async () => {
    const assistant = new WorkspaceAssistant({
        getPublic() { throw Error("unexpected source access") },
        async describe() { throw Error("unexpected metadata access") },
        prepareRead: fixturePrepareRead,
        isScopeCurrent: () => true,
    }, () => { throw Error("unexpected model selection") })
    for (const instruction of ["创建一个订单管理工作台", "介绍功能", "有哪些表？"]) {
        const input = assistantInput({ instruction, datasourceIds: [] })
        await assert.rejects(assistant.turn(input, turnOptions), { code: "invalid_input", message: "请至少选择一个数据源。" })
    }
})

test("a scoped question can end without a document", async () => {
    const assistant = new WorkspaceAssistant(source, () => ({
        async request() {
            return { kind: "finish", blocks: [{ kind: "question", text: "请选择统计范围。" }] }
        },
    }))
    const result = await assistant.turn(assistantInput(task), turnOptions)
    const first = result[0]
    assert.ok(first?.kind === "question" && !first.choicesRef)
    assert.deepEqual(result, [{ kind: "question", modelText: true, text: "请选择统计范围。", options: [] }])
})

test("no client intent, tool result, or role injection and no forged or unobserved bindings", async () => {
    const input = assistantInput(task)
    for (const key of ["role", "intent", "tool", "results", "document"]) {
        assert.equal(assistantTurnSchema.safeParse({ ...input, [key]: "x" }).success, false)
    }
    for (const step of [finishDraft("r1"), toolCall("unknown", {}), propose,
        { kind: "finish", blocks: [{ kind: "text", text: "伪造", refs: ["r1"] }] },
        { kind: "finish", blocks: [{ kind: "draft", document }] }]) {
        const assistant = new WorkspaceAssistant(source, () => ({ request: async () => step }))
        assertClarification(await assistant.turn(input, turnOptions))
    }
})

test("configuration or session revoked during a call stops the next send, duplicate turns release on failure", async () => {
    let current = true
    let calls = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(_context, { beforeSend }) {
            beforeSend(128)
            calls++
            current = false
            return inspect
        },
    }))
    const options = { ...turnOptions, assertCurrent() {
        if (!current) throw new ServiceError("unauthorized", "expired")
    } }
    const first = assistant.turn(assistantInput(task), options)
    await assert.rejects(assistant.turn(assistantInput(task), options), { reason: "ai_duplicate_turn" })
    await assert.rejects(first, { code: "unauthorized" })
    current = true
    await assert.rejects(assistant.turn(assistantInput(task), options), { code: "unauthorized" })
    assert.equal(calls, 2)
})

test("a single-table SQL creation returns the actual binding without a progress declaration", async () => {
    let progress
    const steps = [inspect, toolCall("propose_workspace", { create: { queries: [{ datasourceId: id, sql: document.queries[0]!.sql }], title: "测试", components: [{ type: "table" }] } })]
    const assistant = new WorkspaceAssistant(source, () => ({ async request() {
        assert.ok(steps.length)
        return steps.shift()
    } }))
    const blocks = await assistant.turn(assistantInput(task), { ...turnOptions, onFeedback(value) { progress = value.taskProgress } })
    assert.equal(blocks[0]?.kind, "draft")
    assert.equal(progress, undefined)
    assert.partialDeepStrictEqual(blocks[0].document, { queries: [{ fields: [field] }], components: [{ type: "table", queryId: blocks[0].document.queries[0]?.id }] })
})
