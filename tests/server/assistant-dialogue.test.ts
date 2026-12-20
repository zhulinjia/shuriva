import { assistantTurnSchema, assistantResponseSchema } from "../../shared/schemas/assistant-turn.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { z } from "zod"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import type { WorkspaceModel } from "../../server/ai/workspace-model.js"
import type { RegisteredTool } from "../../server/ai/workspace-tools.js"
import { assistantInput, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const second = randomUUID()
const sources = {
    getPublic: (sourceId: string) => ({ id: sourceId, engine: "sqlite" as const, name: sourceId === id ? "甲" : "乙" }),
    describe: async (sourceId: string) => ({
        tables: [{ name: "shared", columns: [{ name: sourceId === id ? "alpha" : "beta", type: "TEXT" }] }],
        preferences: emptyDatasourcePreferences(), warnings: [],
    }),
    isScopeCurrent: () => true,
}
const task = { datasourceIds: [id, second], instruction: "帮我看看项目里可做关联的标识符" }
const finish = (block: object) => ({ kind: "finish", blocks: [block] })

test("question lists get one correction while SQL placeholders and links stay in prose", async () => {
    const question = { kind: "question", text: "哪张表？" }
    const text = "参数示例 WHERE a = ? AND b = ?，链接 https://example.org/?a=1 和 https://example.org/?b=2"
    for (const first of [[question, question], [{ kind: "text", text: "哪张表？哪个字段？" }], [{ kind: "text", text }]]) {
        let calls = 0
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(raw) {
                calls++
                if (calls === 1) return { kind: "finish", blocks: first }
                assert.ok((raw as { invalidQuestion?: string }).invalidQuestion)
                return finish({ kind: "text", text })
            },
        }))
        const [result] = await assistant.turn(assistantInput(task), turnOptions)
        assert.ok(result?.kind === "text" && result.text === text)
        assert.equal(calls, first[0]?.text === text ? 1 : 2)
    }
})

test("a validator question survives a short answer without becoming evidence for a null predicate", async () => {
    const input = assistantInput({ datasourceIds: [id], instruction: "增加人数统计和每日趋势图" })
    const observed: { question?: string; goal?: string; instruction: string }[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(raw) {
            const ctx = raw as MockContext & (typeof observed)[number]
            if (!ctx.results.length) {
                observed.push(ctx)
                return toolCall("describe_dataset", { sourceId: id, tableName: "shared" })
            }
            const candidate = {
                version: 2, title: "人数", queries: [{ id: "q", datasourceId: id, table: "shared", fields: ["people"],
                    aggregates: [{ field: "alpha", fn: "countDistinct", as: "people" }],
                    filters: [{ field: "alpha", operator: "ne", value: null }] }],
                components: [{ id: "card", type: "metric", title: "人数", field: "people", queryId: "q" }],
            }
            return toolCall("propose_workspace", { mode: "create", presentation: "live", candidate })
        },
    }))
    const [first] = await assistant.turn(input, turnOptions)
    assert.ok(first?.kind === "question" && first.choicesRef && first.text.includes("非空"))
    assert.ok(!first.text.includes("字段名=实际值"))
    const continuation = { goal: input.instruction, choicesRef: first.choicesRef, choices: first.options }
    const next = { ...input, requestId: randomUUID(), instruction: "会员充值金额", continuation }
    const [again] = await assistant.turn(next, turnOptions)
    assert.equal(again?.kind, "question")
    assert.equal(observed[1]?.goal, input.instruction)
    assert.equal(observed[1]?.instruction, next.instruction)
    assert.equal(observed[1]?.question, first.text)
    await assert.rejects(assistant.turn(next, { ...turnOptions, session: "changed" }), { reason: "ai_source_scope_changed" })
    assert.equal(observed.length, 2)
    for (const instruction of ["不按 alpha 筛选", "不要按 alpha != null 筛选", "只统计 alpha 为空的记录", "不要筛选"]) {
        const [declined] = await assistant.turn({ ...next, instruction, continuation: {
            ...continuation, goal: "只统计 alpha 非空的记录", clarification: "alpha != null",
        } }, turnOptions)
        assert.equal(declined?.kind, "question")
    }
    const [accepted] = await assistant.turn({ ...next, instruction: first.options[0]!.label }, turnOptions)
    assert.ok(accepted?.kind === "draft")
    assert.deepEqual(accepted.document.queries[0]?.filters, [{ field: "alpha", operator: "ne", value: null }])
})

test("a free-form question with zero choices is resumable without replaying a fabricated or stale question", async () => {
    const text = "希望统计哪个日期范围？"
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(raw) {
            const ctx = raw as { question?: string; choices?: unknown[]; invalidQuestion?: string }
            if (!ctx.question) return finish({ kind: "question", text })
            assert.equal(ctx.question, text)
            assert.equal(ctx.choices, undefined)
            if (!ctx.invalidQuestion) return finish({ kind: "question", text })
            assert.match(ctx.invalidQuestion, /上轮/)
            return finish({ kind: "text", text: "已收到范围" })
        },
    }))
    const [q] = await assistant.turn(assistantInput(task), turnOptions)
    assert.ok(q?.kind === "question" && q.choicesRef)
    const continuation = { goal: task.instruction, choices: [], choicesRef: q.choicesRef }
    const reply = assistantTurnSchema.parse({ ...assistantInput(task), instruction: "本周", continuation })
    assert.equal((await assistant.turn(reply, turnOptions))[0]?.kind, "text")
    await assert.rejects(assistant.turn({ ...reply, datasourceIds: [id] }, turnOptions), { reason: "ai_source_scope_changed" })
    assert.equal(assistantTurnSchema.safeParse({ ...reply, continuation: { ...continuation, question: "自造问题" } }).success, false)
})

test("new registered capabilities can be selected and cited without a business intent branch", async () => {
    const name = "inspect_key_types"
    let uses = 0
    const extra: RegisteredTool = {
        name,
        description: "Compare projected key types",
        inputSchema: z.strictObject({}),
        execute: (_, { getDataset }) => {
            uses++
            const type = (sourceId: string) => getDataset(sourceId, "shared")?.columns.at(0)?.type
            return { ok: true, data: { equal: type(id) === type(second) } }
        },
    }
    const advertised: boolean[] = []
    const model: WorkspaceModel = {
        async request(context, options) {
            const { results } = context as MockContext
            advertised.push(Object.hasOwn(options.tools, name))
            if (!results.length) return toolCall(name, {})
            assert.deepEqual(results[0]?.data, { equal: true })
            return finish({ kind: "text", text: "类型一致，尚不能据此确认业务关联。", refs: ["r1"] })
        },
    }
    const input = assistantInput(task)
    const unregistered = new WorkspaceAssistant(sources, () => model)
    await assert.rejects(unregistered.turn(input, turnOptions), { reason: "ai_invalid_tool_call" })
    assert.equal(uses, 0)
    const registered = new WorkspaceAssistant(sources, () => model, { extensions: [extra] })
    const answer = await registered.turn(input, turnOptions)
    assert.equal(answer[0]?.kind, "text")
    assert.equal(uses, 1)
    assert.deepEqual(advertised, [false, true, true])
})

test("the same prompt follows the observed candidates, and a chosen table narrows all subsequent calls", async () => {
    const outbound: string[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            outbound.push(JSON.stringify(context))
            const { results, choices } = context as MockContext & { choices?: { target?: { sourceId: string } }[] }
            if (choices) {
                assert.equal(choices[1]?.target?.sourceId, second)
                return finish({ kind: "text", text: "已识别补充说明。" })
            }
            if (!results.length) return toolCall("list_datasets", {})
            const { datasets } = results[0]!.data as { datasets: { sourceId: string; tableName: string }[] }
            if (datasets.length > 1) return finish({ kind: "question", text: "哪个来源？",
                options: [{ label: "错误来源乙", ref: "r1:0" }, { label: "错误来源甲", ref: "r1:1" }] })
            if (results.length === 1) return toolCall("describe_dataset", { sourceId: datasets[0]!.sourceId, tableName: "shared" })
            return finish({ kind: "evidence", ref: "r2" })
        },
    }))
    const [question] = await assistant.turn(assistantInput(task), turnOptions)
    assert.ok(question?.kind === "question" && question.choicesRef)
    assert.deepEqual(question.options.map(({ label }) => label), ["甲 · shared", "乙 · shared"])
    const continuation = { goal: task.instruction, choicesRef: question.choicesRef, choices: question.options }
    const reply = { ...assistantInput({ ...task, instruction: "第二个" }), continuation }
    const calls = outbound.length
    await assert.rejects(assistant.turn({ ...reply, continuation: { ...continuation, choices: question.options.toReversed() } }, turnOptions))
    assert.equal(outbound.length, calls)
    await assistant.turn(reply, turnOptions)
    outbound.length = 0
    const next = { ...assistantInput(task), continuation: { goal: task.instruction, objectRef: question.options[1]!.ref } }
    const [evidence] = await assistant.turn(next, turnOptions)
    assert.ok(evidence?.kind === "evidence")
    assert.equal(evidence.rows[0]?.cells[0], "beta")
    assert.ok(outbound.every((body) => !body.includes(id) && !body.includes("alpha") && !body.includes("甲")))
    assert.ok(outbound.every((body) => !body.includes(question.options[1]!.ref!)))
})

test("private source names are not included in model warnings, even in a partial answer", async () => {
    const assistant = new WorkspaceAssistant({
        ...sources,
        describe: async (sourceId) => {
            if (sourceId === second) throw new Error("sensitive connection detail")
            return sources.describe(sourceId)
        },
    }, () => ({
        async request(context) {
            const body = JSON.stringify(context)
            assert.ok(!body.includes("乙") && !body.includes(second) && !body.includes("sensitive"))
            return finish({ kind: "text", text: "只能分析部分来源。" })
        },
    }))
    await assistant.turn(assistantInput(task), turnOptions)
})

test("a second question after an explicit selection stays in the original narrowed scope", async () => {
    let selected = false
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const content = JSON.stringify(context)
            if (selected) assert.ok(!content.includes("甲") && !content.includes(id))
            const { results, choices } = context as MockContext & { choices?: unknown[] }
            if (choices) return finish({ kind: "text", text: "ok" })
            if (!results.length) return toolCall("list_datasets", {})
            if (selected) return finish({ kind: "question", text: "哪个日期？", options: [{ label: "付款日期" }] })
            return finish({ kind: "evidence", ref: "r1" })
        },
    }))
    const [tables] = await assistant.turn(assistantInput(task), turnOptions)
    assert.ok(tables?.kind === "evidence")
    const objectRef = tables.rows[1]!.objectRef
    assert.ok(objectRef)
    selected = true
    const [question] = await assistant.turn({ ...assistantInput(task), continuation: { objectRef } }, turnOptions)
    assert.ok(question?.kind === "question")
    const choices = { choices: question.options, choicesRef: question.choicesRef }
    const next = assistantTurnSchema.parse({ ...assistantInput(task), instruction: "付款日期", continuation: { ...choices, objectRef } })
    const [reply] = await assistant.turn(next, turnOptions)
    assert.equal(reply?.kind, "text")
    await assert.rejects(assistant.turn({ ...next, continuation: choices }, turnOptions), { reason: "ai_source_scope_changed" })
})

test("independent encrypted choices for the same task share one in-flight request", async () => {
    let decisions = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results, selection, page, choices } = context as MockContext & { selection?: object; page?: object; choices?: object }
            if (selection || page || choices) {
                decisions++
                return finish({ kind: "text", text: "已收到。" })
            }
            if (!results.length) return toolCall("list_datasets", {})
            return { kind: "finish", blocks: [
                { kind: "evidence", ref: "r1" },
                { kind: "question", text: "请选择", options: [{ label: "表", ref: "r1:0" }] },
            ] }
        },
    }))
    async function tab() {
        const [block, question] = await assistant.turn(assistantInput(task), turnOptions)
        assert.ok(block?.kind === "evidence" && question?.kind === "question")
        const row = block.rows[0]!
        assert.ok(row.objectRef && row.pageRef && question.choicesRef)
        return [
            { objectRef: row.objectRef },
            { pageRef: row.pageRef },
            { choicesRef: question.choicesRef, choices: question.options },
        ]
    }
    const first = await tab()
    const secondTab = await tab()
    for (const [index, continuation] of first.entries()) {
        assert.notDeepEqual(continuation, secondTab[index])
        const pending = assistant.turn({ ...assistantInput(task), continuation }, turnOptions)
        await assert.rejects(assistant.turn({ ...assistantInput(task), continuation: secondTab[index] }, turnOptions),
            { reason: "ai_duplicate_turn" })
        await pending
        await assistant.turn({ ...assistantInput(task), continuation: secondTab[index] }, turnOptions)
    }
    assert.equal(decisions, 6)
})

test("same-name sources have distinct choices and whitespace in physical table names survives HTTP validation", async () => {
    const duplicate = {
        ...sources, getPublic: (sourceId: string) => ({ ...sources.getPublic(sourceId), name: "同名库" }),
        describe: async (sourceId: string) => {
            const schema = await sources.describe(sourceId)
            schema.tables[0]!.name = "shared "
            return schema
        },
    }
    const assistant = new WorkspaceAssistant(duplicate, () => ({
        async request(context) {
            const { results, choices } = context as MockContext & { choices?: { target: { tableName: string } }[] }
            if (choices) {
                assert.equal(choices[0]?.target.tableName, "shared ")
                return finish({ kind: "text", text: "已收到" })
            }
            if (!results.length) return toolCall("list_datasets", {})
            return finish({ kind: "question", text: "哪个来源？", options: [{ label: "甲", ref: "r1:0" }, { label: "乙", ref: "r1:1" }] })
        },
    }))
    const blocks = await assistant.turn(assistantInput(task), turnOptions)
    const [q] = assistantResponseSchema.parse({ blocks, traceId: randomUUID(), requestId: randomUUID() }).blocks
    assert.ok(q?.kind === "question" && q.choicesRef)
    assert.notEqual(q.options[0]?.label, q.options[1]?.label)
    assert.ok(q.options[0]?.label.includes(id.slice(0, 8)) && q.options[1]?.label.includes(second.slice(0, 8)))
    const reply = assistantTurnSchema.parse({ ...assistantInput(task), continuation: { choices: q.options, choicesRef: q.choicesRef } })
    await assistant.turn(reply, turnOptions)
})
