import { unavailableExplanation, proposalDocument } from "../fixtures/assistant-input.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { aiFailure } from "../../server/ai/failure.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { ServiceError } from "../../server/errors.js"
import { assistantResponseSchema, assistantTurnSchema } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { fixturePrepareRead, fixtureSchema, assertClarification, assistantInput, finishDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const task = { datasourceIds: [id], instruction: "看看有多少人订单" }
const target = { sourceId: id, tableName: "orders" }
const sources = {
    getPublic: () => ({ id, name: "测试", engine: "sqlite" as const }),
    describe: async () => fixtureSchema({
        warnings: [],
        tables: [{ name: "orders", columns: [{ name: "buyer_id", type: "INTEGER" }] }],
    }),
    prepareRead: fixturePrepareRead,
    isScopeCurrent: () => true,
}
const inspect = toolCall("describe_dataset", target)
const marker = "rejected-" + randomUUID()
const people = {
    version: 3, title: "下单人数",
    queries: [{ id: "q", datasourceId: id, operation: queryOperation, table: "orders", fields: ["people"], sql: "SELECT COUNT(DISTINCT buyer_id) AS people FROM orders" }],
    components: [{ type: "metric", id: "card", queryId: "q", field: "people", title: "下单人数" }],
}
const propose = (title: string) => toolCall("propose_workspace", { create: proposalDocument({ ...people, title, queries: people.queries.map(({ id, datasourceId, sql }) => ({ id, datasourceId, sql })) }) })
const mixed = { kind: "metadata", calls: [toolCall("describe_dataset", target), propose(marker)] }

test("a mixed batch runs no calls and one new decision can use the already observed order fields", async () => {
    const catalog = { kind: "metadata", calls: [toolCall("list_datasets", {}), toolCall("list_workspace_capabilities", {})] }
    const steps = [catalog, inspect, mixed, propose(people.title)]
    const sent: MockContext[] = []
    const tools: string[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(raw, { beforeSend }) {
            beforeSend(Buffer.byteLength(JSON.stringify(raw)))
            const context = raw as MockContext
            sent.push(context)
            const accepted = context.results.find(item => item.tool === "propose_workspace")
            return accepted ? finishDraft(accepted.ref) : steps.shift()
        },
    }))
    const [draft] = await assistant.turn(assistantInput(task), { ...turnOptions, onToolEvent: e => tools.push(e.tool) })
    assert.deepEqual(tools, ["list_datasets", "list_workspace_capabilities", "describe_dataset", "propose_workspace"])
    assert.equal(steps.length, 0)
    assert.deepEqual(sent[3]?.results, sent[2]?.results)
    assert.deepEqual(sent[3]?.results.map(item => item.tool), tools.slice(0, 3))
    assert.ok(!JSON.stringify([sent, draft]).includes(marker))
    assert.ok(draft?.kind === "draft" && draft.document.title === people.title)
    assert.deepEqual(draft.document.queries[0]?.sql, people.queries[0]?.sql)
})

test("an expanded reply with too many evidence blocks can be corrected before HTTP serialization", async () => {
    const tables = Array.from({ length: 17 }, (_, index) => ({ name: "table" + index, columns: [{ name: "id", type: "INTEGER" }] }))
    const batch = { kind: "metadata", calls: tables.map(t => toolCall("describe_dataset", { sourceId: id, tableName: t.name })) }
    const oversized = { kind: "finish", blocks: Array.from({ length: 16 }, (_, i) =>
        ({ kind: "text", text: "字段信息", refs: ["r" + (i + 1), "r" + (i + 2)] })) }
    const steps = [batch, oversized, { kind: "finish", blocks: [{ kind: "evidence", ref: "r1" }] }]
    const assistant = new WorkspaceAssistant({
        ...sources, describe: async () => fixtureSchema({ tables, warnings: [] }),
    }, () => ({ async request() { return steps.shift() } }))
    const input = assistantInput(task)
    const blocks = await assistant.turn(input, turnOptions)
    assert.equal(steps.length, 0)
    assert.equal(blocks[0]?.kind, "evidence")
    assert.equal(assistantResponseSchema.safeParse({ requestId: input.requestId, traceId: randomUUID(), blocks }).success, true)
})

test("a selected table does not replace an explicit model question with a server-generated field lookup", async () => {
    const calls: string[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(raw) {
            const { results } = raw as MockContext
            if (!results.length) return { kind: "finish", blocks: [{ kind: "question", text: "下单人的标识是哪一列？" }] }
            return { kind: "finish", blocks: [{ kind: "evidence", ref: results[0]?.ref }] }
        },
    }))
    const [block] = await assistant.turn({ ...assistantInput(task), tableTarget: target }, {
        ...turnOptions, onToolEvent: event => calls.push(event.tool),
    })
    assert.ok(block?.kind === "question" && block.text === "下单人的标识是哪一列？")
    assert.deepEqual(calls, [])
})

test("a malformed single metadata read gets one chance to correct before any tool runs", async () => {
    const calls: string[] = []
    const steps = [toolCall("list_datasets", { cursor: -1 }), inspect, { kind: "finish", blocks: [{ kind: "evidence", ref: "r2" }] }]
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request() { return steps.shift() },
    }))
    const [block] = await assistant.turn(assistantInput(task), { ...turnOptions, onToolEvent: event => calls.push(event.tool) })
    assert.equal(block?.kind, "evidence")
    assert.deepEqual(calls, ["describe_dataset"])
    assert.equal(steps.length, 0)
})

test("the optional summary cannot discard a valid draft or bypass an explicit cancellation", async () => {
    for (const mode of ["invalid", "unavailable", "quota", "cancel", "slow"] as const) {
        const controller = new AbortController()
        const submit = propose(people.title)
        const steps = [inspect, { ...submit, args: { ...submit.args, followUp: true } }]
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(_context, { tools, signal }) {
                if (steps.length) return steps.shift()
                assert.deepEqual(Object.keys(tools), [])
                if (mode === "invalid") return { kind: "broken" }
                if (mode === "quota") throw aiFailure("ai_daily_budget_exhausted")
                if (mode === "cancel") controller.abort()
                if (mode === "slow") return new Promise((_, reject) => {
                    const timeout = setTimeout(() => reject(new Error("optional summary did not time out")), 10_000)
                    signal.addEventListener("abort", () => clearTimeout(timeout), { once: true })
                })
                throw aiFailure("ai_provider_unavailable")
            },
        }))
        const result = assistant.turn(assistantInput(task), { ...turnOptions, signal: controller.signal })
        if (mode === "cancel") await assert.rejects(result, { reason: "ai_cancelled" })
        else {
            const [draft] = await result
            assert.ok(draft?.kind === "draft" && draft.document.title === people.title)
            assert.deepEqual(draft.document.queries[0]?.sql, people.queries[0]?.sql)
        }
    }
})

for (const surface of ["create", "edit"] as const) {
    test(`${surface} keeps malformed decisions out of dialogue but retains the prior request and failure`, async () => {
        const current = surface === "edit" ? workspaceDocumentSchema.parse(people) : undefined
        const input = { ...assistantInput({ ...task, current }), conversationId: randomUUID() }
        type Prompt = { dialogue?: { user?: string; blocked?: string }[]; instruction: string; question?: string }
        const sent: Prompt[] = []
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(raw, options) {
                if (options.finishMode === "explanation") return unavailableExplanation(raw, options)
                options.beforeSend(Buffer.byteLength(JSON.stringify(raw)))
                sent.push(raw as Prompt)
                if (sent.length <= 3) return { kind: "malformed", text: marker }
                return { kind: "finish", blocks: [{ kind: "text", text: "已收到统计口径。" }] }
            },
        }))
        let dialogueRef: string | undefined
        const blocks = await assistant.turn(input, { ...turnOptions, onDialogue(value) { dialogueRef = value } })
        const response = assistantResponseSchema.parse({ requestId: input.requestId, traceId: randomUUID(), blocks })
        assert.equal(sent.length, 3)
        assert.equal(response.blocks.length, 1)
        const [question] = response.blocks
        assert.ok(question?.kind === "question" && !question.options.length)
        assert.equal(question.blocked, "no_progress")
        assert.doesNotMatch(question.text, /ai_invalid|propose_workspace|query_dataset|finish_turn/)
        assert.doesNotMatch(question.text, /[？?]|请确认|请补充/)
        const next = assistantTurnSchema.parse({
            ...input, requestId: randomUUID(), instruction: "按下单人去重",
            dialogueRef,
        })
        assert.equal((await assistant.turn(next, turnOptions))[0]?.kind, "text")
        assert.equal(sent.length, 4)
        assert.equal(sent[3]?.question, undefined)
        assert.partialDeepStrictEqual(sent[3]?.dialogue?.[0], { user: input.instruction, blocked: "no_progress" })
        assert.ok(!("pendingTask" in sent[3]!))
        assert.equal(sent[3]?.instruction, next.instruction)
        assert.ok(!JSON.stringify([sent, blocks]).includes(marker))
    })

    test(`${surface} does not bounce a repeated technical failure back as a new task clarification`, async () => {
        const current = surface === "edit" ? workspaceDocumentSchema.parse(people) : undefined
        const input = { ...assistantInput({ ...task, current }), conversationId: randomUUID() }
        let requests = 0
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(context, options) {
                if (options.finishMode === "explanation") return unavailableExplanation(context, options)
                requests++
                return { kind: "malformed" }
            },
        }))
        let dialogueRef: string | undefined
        const [first] = await assistant.turn(input, { ...turnOptions, onDialogue(value) { dialogueRef = value } })
        assert.ok(first?.kind === "question" && !first.options.length)
        assert.equal(first.blocked, "no_progress")
        const [second] = await assistant.turn({
            ...input, requestId: randomUUID(), instruction: "重试",
            dialogueRef,
        }, turnOptions)
        assert.equal(requests, 6)
        assert.ok(second?.kind === "text" || second?.kind === "question" && !second.options.length)
        assert.equal(second.blocked, first.blocked)
        assert.ok(second.text.includes(first.text))
        assert.doesNotMatch(second.text, /[？?]|请确认|请补充/)
    })
}

test("repeated invalid proposals stop on stalled progress even with extra repair allowance", async () => {
    const current = workspaceDocumentSchema.parse(people)
    for (const [repairs, stallLimit, expected] of [[6, 2, 3], [0, 5, 1], [1, 5, 2]] as const) {
        let calls = 0
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(_input,options) { if(options.finishMode==="explanation") return { kind:"finish",blocks:[] }; calls++; return toolCall("propose_workspace", { operations: [] }) },
        }), { limits: { ...defaultAssistantLimits, repairs, stallLimit } })
        const result = await assistant.turn(assistantInput({ ...task, current }), turnOptions)
        assert.match(assertClarification(result).text, /工作台|修改/)
        assert.equal(calls, expected)
    }
})

test("reusing an observed single measure binds only the explicit output", async () => {
    const current = workspaceDocumentSchema.parse(people)
    const steps = [toolCall("describe_workspace", {}), inspect, toolCall("propose_workspace", { operations: [
            { type: "component.add", component: { id: "second", type: "metric", title: "用户总数", queryId: "q", field:"people" } },
        ] })]
    const assistant = new WorkspaceAssistant(sources, () => ({ async request() { return steps.shift() } }))
    const [draft] = await assistant.turn(assistantInput({ ...task, current, instruction: "新增一张相同的统计卡" }), turnOptions)
    assert.ok(draft?.kind === "draft")
    assert.deepEqual(draft.document.queries, current.queries)
    assert.deepEqual(draft.document.components[0], current.components[0])
    assert.partialDeepStrictEqual(draft.document.components[1], { field: "people", queryId: "q" })
})

test("a claimed edit without a proposal gets one reminder and can still deliver the planned change", async () => {
    const current = workspaceDocumentSchema.parse({ version: 3, title: "下单记录",
        queries: [{ id: "q", datasourceId: id, operation: queryOperation, table: "orders", fields: ["buyer_id"], sql: "SELECT buyer_id FROM orders" }],
        components: [{ id: "list", type: "table", title: "订单列表", queryId: "q" }],
    })
    const input = assistantInput({ ...task, current, instruction: "为订单列表加一个总数卡片" })
    let calls = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(raw) {
            calls++
            if (calls === 1) return toolCall("describe_workspace", {})
            if (calls === 2) return toolCall("propose_workspace",{operations:[{ type:"component.add",component:{ type:"count",id:"total",title:"已复制。",queryId:"unknown" } }] })
            assert.ok("validation" in (raw as object))
            assert.ok(!JSON.stringify(raw).includes("已复制。"))
            const component = { type: "count", id: "total", title: "总数", queryId: "q" }
            return toolCall("propose_workspace", { operations: [{ type: "component.add", component }] })
        },
    }))
    const [block] = await assistant.turn(input, turnOptions)
    assert.equal(calls, 3)
    assert.ok(block?.kind === "draft" && block.document.components[1]?.id === "total")
})

test("the model sees the prior question and the new answer without a keyword-based rewrite", async () => {
    let calls = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(raw) {
            calls++
            if (calls === 1) return { kind: "finish", blocks: [{ kind: "question", text: "按哪一列去重？" }] }
            assert.equal(calls, 2)
            assert.match(JSON.stringify(raw), /按哪一列去重？/)
            assert.partialDeepStrictEqual(raw, { instruction: "按 buyer_id 去重" })
            return { kind: "finish", blocks: [{ kind: "text", text: "按哪一列去重？" }] }
        },
    }))
    const input = { ...assistantInput(task), conversationId: randomUUID() }
    let dialogueRef: string | undefined
    const [first] = await assistant.turn(input, { ...turnOptions, onDialogue(value) { dialogueRef = value } })
    assert.ok(first?.kind === "question" && dialogueRef)
    const [second] = await assistant.turn({
        ...input, requestId: randomUUID(), instruction: "按 buyer_id 去重",
        dialogueRef,
    }, turnOptions)
    assert.equal(calls, 2)
    assert.partialDeepStrictEqual(second, { kind: "text", text: first.text, modelText: true })
})

for (const change of ["schema", "session"] as const) {
    test(`a ${change} change during recovery stops the next model request`, async () => {
        let sends = 0
        let active = true
        const assistant = new WorkspaceAssistant({
            ...sources,
            async describe() {
                const schema = await sources.describe()
                if (sends === 2) {
                    if (change === "schema") schema.tables[0]!.columns[0]!.type = "TEXT"
                    else active = false
                }
                return schema
            },
        }, () => ({
            async request() { return ++sends === 1 ? inspect : mixed },
        }))
        const result = assistant.turn(assistantInput(task), {
            ...turnOptions,
            assertCurrent() { if (!active) throw new ServiceError("unauthorized", "会话已失效。") },
        })
        await assert.rejects(result, change === "schema" ? { reason: "ai_source_scope_changed" } : { code: "unauthorized" })
        assert.equal(sends, 2)
    })
}
