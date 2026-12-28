import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { describeForModel } from "../../server/ai/candidate-editor.js"
import { TurnResults } from "../../server/ai/turn-results.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, assertDraft, finishDraft, fixturePrepareRead, fixtureSchema, scriptedDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"

const source = randomUUID()
const sources = {
    getPublic: () => ({ id: source, name: "local", engine: "sqlite" as const }),
    describe: async () => fixtureSchema({ warnings: [], tables: ["alpha", "beta"].map(name => ({
        name, columns: [{ name: "id", type: "TEXT" }],
    })) }),
    prepareRead: fixturePrepareRead,
    isScopeCurrent: () => true,
}

function page(tables: string[]) {
    return workspaceDocumentSchema.parse({
        version: 2, title: "test",
        queries: tables.map((table, i) => ({
            id: "q" + i, operation: queryOperation, table, datasourceId: source, fields: ["id"], sql: "SELECT id FROM " + table,
        })),
        components: tables.map((_, i) => ({ type: "table", id: "c" + i, queryId: "q" + i, title: "列表" })),
    })
}

test("planning can inspect both tables before selecting identical looking widgets and committing one atomic batch", async t => {
    for (const order of [["alpha", "beta"], ["beta", "alpha"]]) {
        const current = page(order)
        const transport = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
            const { messages, tools } = JSON.parse(String(init.body))
            const prompt = JSON.parse(messages[1].content)
            if (prompt.purpose !== "edit_plan") {
                const draft = prompt.results.find((r: { tool: string }) => r.tool === "propose_workspace")
                return Response.json(chatToolReply({ blocks: [{ kind: "draft", ref: draft.ref }] }, "finish_turn"))
            }
            const names = tools.map((tool: { function: { name: string } }) => tool.function.name)
            assert.ok(names.includes("describe_dataset") && names.includes("plan_workspace"))
            assert.ok(names.includes("propose_workspace"))
            if (!prompt.results?.length) {
                const reply = chatToolReply({}, "describe_workspace")
                reply.choices[0]!.message.tool_calls = order.map((tableName, i) => ({
                    ...chatToolReply({ sourceId: source, tableName, delivery: { goal: "edit", requirements: [{ requirement: "调整列名" }] } },
                        "describe_dataset").choices[0]!.message.tool_calls[0]!,
                    id: "r" + i,
                }))
                return Response.json(reply)
            }
            assert.equal(prompt.results.length, 2)
            const actions = prompt.bindings.map((b: { tableName: string; componentIds: string[] }) => ({
                kind: "rename", targetId: b.componentIds[0], title: b.tableName,
            }))
            actions.push({ kind: "tableColumns", targetId: "c0", columns: [{ field: "id", label: "No." }] })
            return Response.json(chatToolReply({ actions }, "plan_workspace"))
        })
        const assistant = new WorkspaceAssistant(sources, () => new ConfiguredWorkspaceModel({
            provider: "deepseek", model: "local", baseUrl: "https://mock.invalid", apiKey: "test",
        }))
        const blocks = await assistant.turn(assistantInput({ current, instruction: "alpha", datasourceIds: [source] }), turnOptions)
        transport.mock.restore()
        const result = assertDraft(blocks)
        assert.deepEqual(result.components.map(c => c.title), order)
        assert.deepEqual(result.queries, current.queries)
        const first = result.components[0]
        assert.ok(first?.type === "table" && first.columns?.[0]?.label === "No.")
        assert.deepEqual(current.components.map(c => c.title), ["列表", "列表"])
    }
})

test("authorized SQL definitions and parameters reach the planner intact", async () => {
    const current = page(["alpha"])
    const query = current.queries[0]!
    query.sql = "SELECT id FROM alpha WHERE id <> :private GROUP BY id HAVING COUNT(*) > 174 ORDER BY id"
    query.parameters = { private: "never-send" }
    let received: unknown
    const assistant = new WorkspaceAssistant(sources, () => ({
        async planEdit(context) {
            received = context
            return { kind: "call", tool: "plan_workspace", args: { actions: [{ kind: "clarify", question: "请确认条件" }] } }
        },
        async request() { throw Error("Unexpected proposal") },
    }))
    await assistant.turn(assistantInput({ current, instruction: "调整排序", datasourceIds: [source] }), turnOptions)
    const projection = received as { queries?: unknown }
    assert.deepEqual(projection.queries, [{ id: "q0", datasourceId: source, sql: query.sql, limit: query.limit, parameters: query.parameters }])
    assert.equal(describeForModel(current).queries[0]?.sql, query.sql)
})

test("large workspaces expose a small directory and complete definitions on demand", async () => {
    const current = page(Array.from({ length: 6 }, () => "alpha"))
    for (const [i, q] of current.queries.entries()) {
        q.sql += " WHERE id <> :label"
        q.parameters = { label: "large-value-" + i + "x".repeat(3072) }
    }
    const sent: MockContext[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(raw) {
            const context = raw as MockContext
            sent.push(context)
            if (!context.results.length) return toolCall("describe_workspace", {})
            if (context.results.length === 1) return toolCall("describe_workspace", { queryId: "q4" })
            return { kind: "finish", blocks: [{ kind: "text", text: "已查看", refs: [] }] }
        },
    }), { limits: { ...defaultAssistantLimits, toolOutputBytes: 4900 } })
    const result = await assistant.turn(assistantInput({ current, instruction: "查看定义", datasourceIds: [source] }), turnOptions)
    assert.equal(result[0]?.kind, "text")
    assert.equal(sent.length, 3)
    assert.doesNotMatch(JSON.stringify(sent.slice(0, 2)), /large-value/)
    const catalog = sent[1]?.results[0]?.data as { queries: unknown[]; components: unknown[]; message: string }
    assert.equal(catalog.components.length, 6)
    assert.equal(catalog.queries.length, 6)
    assert.match(catalog.message, /queryId/)
    assert.deepEqual(sent[2]?.results.at(-1)?.data, { queries: [current.queries[4]] })
    assert.doesNotMatch(JSON.stringify(sent), /large-value-[01235]/)
})

test("omitted draft citations preserve a validated follow-up, forged references cannot mint choices", () => {
    const draft = { kind: "draft" as const, mode: "create" as const, document: page(["alpha"]) }
    const results = new TurnResults()
    const question = { kind: "question" as const, text: "下一步", options: [{ label: "A" }, { label: "B" }] }
    assert.deepEqual(results.deliver([question], draft), [draft, question])
    const invalid = { ...question, options: [{ label: "A", ref: "absent:0" }] }
    assert.deepEqual(results.deliver([invalid], draft), [draft, { ...question, options: [] }])
})

test("workspace exploration exposes the same public panel properties as planning", async () => {
    const original = page(["alpha"])
    const panel = { mode: "group", id: "a", title: "Group", text: "private-note" }
    const document = workspaceDocumentSchema.parse({ ...original, components: [{ ...original.components[0], panel }] })
    const description = JSON.stringify(describeForModel(document))
    assert.match(description, /Group/)
    assert.doesNotMatch(description, /private-note/)
    assert.match(JSON.stringify(document), /private-note/)
    const saved = await scriptedDraft(sources, { current: document, instruction: "Rename", datasourceIds: [source] }, "replace", ctx => ({
        ...(ctx as object), title: "New", queries: [{ id: "q0" }],
    }))
    assert.deepEqual(saved, { ...document, title: "New" })
})

test("an explicitly independent preview can open next to the current document without editing or replacing it", async () => {
    const current = page(["alpha"])
    for (const independent of [true, undefined]) {
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(input) {
                const { results } = input as MockContext
                if (!results.length) return toolCall("describe_workspace", {})
                if (results.length === 1) return toolCall("describe_dataset", { sourceId: source, tableName: "beta" })
                const last = results.at(-1)!
                if (last.tool === "propose_workspace") return finishDraft(last.ref)
                return toolCall("propose_workspace", { mode: "create", independent, presentation: "live", candidate: {
                    version: 2, title: "Separate", queries: [{ id: "b", datasourceId: source, sql: "SELECT id FROM beta" }],
                    components: [{ type: "table", id: "c", queryId: "b", title: "Other" }],
                } })
            },
        }))
        const blocks = await assistant.turn(assistantInput({ current, instruction: "查看另一张表", datasourceIds: [source] }), turnOptions)
        const draft = blocks.find(b => b.kind === "draft")
        if (independent) {
            assert.equal(draft?.mode, "create")
            assert.equal(draft.document.queries[0]?.table, "beta")
        } else assert.equal(draft, undefined)
        assert.deepEqual(current, page(["alpha"]))
    }
})
