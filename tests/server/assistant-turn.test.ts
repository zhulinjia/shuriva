import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { assistantTurnSchema } from "../../shared/schemas/assistant-turn.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { ServiceError } from "../../server/errors.js"
import { assistantInput, finishDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const table = "源_" + randomUUID()
const field = "结构_" + randomUUID()
const task = { instruction: "对照说明，再帮我做一个可筛选的列表", datasourceIds: [id] }
const source = {
    getPublic: () => ({ id, engine: "sqlite" as const, name: "虚构来源" }),
    describe: async () => ({
        tables: [{ name: table, columns: [{ name: field, type: "TEXT" }] }],
        preferences: emptyDatasourcePreferences(), warnings: [],
    }),
    isScopeCurrent: () => true,
}
const document = {
    version: 2, title: "演示", queries: [{ id: "q", datasourceId: id, table, fields: [field] }],
    components: [{ type: "table", id: "view", title: "示例", queryId: "q",
        controls: [{ id: "filter", field, label: "检索", operator: "eq", valueType: "text" }] }],
}
const inspect = toolCall("describe_dataset", { sourceId: id, tableName: table })
const propose = toolCall("propose_workspace", { candidate: document, mode: "create" })

test("one turn composes tool evidence, text and a validated v2 preview for an unfamiliar schema", async () => {
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(context) {
            const { results } = context as MockContext
            const wire = JSON.stringify(context)
            assert.equal(wire.includes(table), results.length >= 1)
            assert.equal(wire.includes(field), results.length >= 2)
            if (!results.length) return toolCall("list_datasets", {})
            if (results.length === 1) return inspect
            if (results.length === 2) return propose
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

test("the same input can end without a document, including when no sources are selected", async () => {
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(_context, { tools }) {
            assert.deepEqual(Object.keys(tools), ["list_workspace_capabilities"])
            return { kind: "finish", blocks: [{ kind: "question", text: "请选择数据源。" }] }
        },
    }))
    const result = await assistant.turn(assistantInput({ ...task, datasourceIds: [] }), turnOptions)
    const first = result[0]
    assert.ok(first?.kind === "question" && first.choicesRef)
    assert.deepEqual(result, [{ kind: "question", text: "请选择数据源。", options: [], choicesRef: first.choicesRef }])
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
        await assert.rejects(assistant.turn(input, turnOptions), ServiceError)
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
