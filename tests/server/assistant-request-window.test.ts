import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { TurnResults, type Observation } from "../../server/ai/turn-results.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { TurnBudget } from "../../server/ai/model-budget.js"
import { projectStep } from "../../server/ai/step-context.js"
import type { TraceEvent } from "../../shared/schemas/assistant-trace.js"
import { assistantInput, assertDraft, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { deliverySchema } from "../../server/ai/schemas/delivery.js"
import { taskProgressSchema } from "../../shared/schemas/task-progress.js"

const id = randomUUID()
const tables = Array.from({ length: 8 }, (_, index) => ({
    name: "demo_table_" + index, kind: "table" as const,
    columns: Array.from({ length: 40 }, (_, i) => ({
        name: "column_" + i, type: "TEXT", nullable: true, comment: "测试字段属性，用于本地测量请求体所占空间。",
    })),
}))
const sources = {
    getPublic: () => ({ id, name: "示例", engine: "sqlite" as const }),
    describe: async () => fixtureSchema({ tables, warnings: [] }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
}
const instruction = "制作业务工作台，核对结构后选择明细。"
const delivery = { goal: "create", requirements: [{ id: "t1", requirement: "制作明细" }] }
const draft = {
    mode: "create", candidate: { version: 2, title: "核验",
        queries: [{ id: "q", datasourceId: id, sql: "SELECT column_0 FROM demo_table_4" }],
        components: [{ type: "table", id: "list", title: "明细", queryId: "q" }] },
}

test("eight tables, fourteen native decisions fit the turn and can recall earlier pages without re-reading", async t => {
    const events: TraceEvent[] = []
    const pages = new Map<string, Observation>()
    let compact = 0
    let expanded = 0
    const requests: { results: Observation[]; tools: string[] }[] = []
    // Hold system, tool declarations and all other envelope fields constant.
    // Expand only the deferred observations for a conservative wire comparison.
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        const wire = String(init.body)
        const body = JSON.parse(wire)
        const prompt = JSON.parse(body.messages[1].content)
        const results: Observation[] = prompt.results
        const index = requests.length
        requests.push({ results, tools: body.tools.map((tool: { function: { name: string } }) => tool.function.name) })
        for (const item of results) {
            if (!pages.has(item.ref)) pages.set(item.ref, item)
        }
        compact += Buffer.byteLength(wire)
        body.messages[1].content = JSON.stringify({ ...prompt, results: results.map(item => pages.get(item.ref)) })
        expanded += Buffer.byteLength(JSON.stringify(body))
        if (index < 8) return Response.json(chatToolReply({
            sourceId: id, tableName: tables[index]!.name, ...(!index && { delivery }),
        }, "describe_dataset"))
        if (index < 13) return Response.json(chatToolReply({ refs: ["r" + (index - 7)] }, "recall_results"))
        return Response.json(chatToolReply(draft, "propose_workspace"))
    })
    const assistant = new WorkspaceAssistant(sources, () => new ConfiguredWorkspaceModel({
        provider: "deepseek", model: "deepseek-flash", baseUrl: "https://mock.invalid", apiKey: "fixture",
    }))
    const blocks = await assistant.turn(assistantInput({ instruction, datasourceIds: [id] }),
        { ...turnOptions, record: event => events.push(event) })
    t.diagnostic(JSON.stringify({ requests: requests.length, compact, expanded }))
    assert.equal(assertDraft(blocks).title, draft.candidate.title)
    assert.equal(requests.length, 14)
    assert.match(JSON.stringify(pages.get("r1")), /测试字段属性/)
    assert.equal(events.filter(e => e.kind === "tool" && e.tool === "describe_dataset").length, 8)
    assert.equal(events.reduce((n, e) => n + (e.kind === "model" ? e.bytes : 0), 0), compact)
    for (let i = 0; i < 5; i++) {
        const ref = "r" + (i + 1)
        assert.ok(requests[i + 8]!.tools.includes("recall_results"))
        assert.partialDeepStrictEqual(requests[i + 8]!.results[i], { ref, data: { deferred: true } })
        assert.deepEqual(requests[i + 9]!.results[i], pages.get(ref))
    }
    assert.ok(compact <= 750 * 1024)
    assert.ok(compact <= 0.7 * expanded)
})

test("forty long requirements and progress fit without dropping different instructions, reasons or dependencies", t => {
    const requirements = Array.from({length:40}, (_, index) => ({
        id: "项".repeat(62) + String(index).padStart(2,"0"),
        requirement: "核".repeat(198) + String(index).padStart(2,"0"),
        proof: "component",
    }))
    const delivery = deliverySchema.parse({goal:"create", requirements, allOrNothing:true})
    const progress = taskProgressSchema.parse({items:requirements.map(({id, requirement}, index) => ({
        id, requirement: index === 0 ? "异" + requirement.slice(1) : requirement,
        status: "blocked", reason:"原".repeat(200), suggestion:"建".repeat(200),
        dependsOn:requirements.slice(Math.max(0,index-(index>=35?3:2)),index).map(r=>r.id),
    }))})
    assert.ok(Buffer.byteLength(JSON.stringify(progress)) <= defaultAssistantLimits.toolInputBytes)
    const prompt = {delivery, taskProgress:progress, results:[]}
    const before = structuredClone(prompt)
    const budget = new TurnBudget()
    const window = projectStep(prompt,new TurnResults(),budget,false,true)
    t.diagnostic(JSON.stringify({full:window.sourceBytes, sent:window.bytes}))
    assert.ok(window.sourceBytes>128*1024)
    assert.doesNotThrow(()=>budget.begin(window.view))
    const report=window.view.taskProgress as typeof progress
    assert.deepEqual(window.view.delivery,delivery)
    assert.deepEqual(report.items.map(item=>({...item,requirement:item.requirement ??
        delivery.requirements.find(r=>r.id===item.id)?.requirement})),progress.items)
    assert.deepEqual(prompt,before)
})

test("result references retain source identity and never recall a draft, validation, private tool, or foreign ref", () => {
    const results = new TurnResults()
    for (const [i, tool] of ["describe_dataset", "inspect_field", "validate_query", "propose_workspace", "describe_dataset"].entries()) {
        results.add({ observation: { ref: "r" + i, tool, data: { sourceId: String(i), name: "same", payload: "x".repeat(500) } } })
    }
    const original = results.observations()
    const small = results.window(1)
    assert.deepEqual(small[0]?.data, { deferred: true, name: "same", sourceId: "0" })
    assert.deepEqual(small.slice(1), original.slice(1))
    for (const ref of ["r1", "r2", "r3", "r4", "r100"]) assert.throws(() => results.recall({ refs: ["r0", ref] }))
    assert.ok(results.recall({ refs: ["r0"] }))
    assert.deepEqual(results.window(1)[0], original[0])
    results.consumeWindow()
    results.window(1)
    assert.equal(results.restore("r0"), false)
    assert.deepEqual(results.observations(), original)
})

test("an oversized recall can be narrowed before it pins any page", () => {
    const results = new TurnResults()
    for (const ref of ["r1", "r2", "r3"]) results.add({
        observation: { ref, tool: "describe_dataset", data: { comment: "字".repeat(500) } },
    })
    const before = results.window(1)
    assert.throws(() => results.recall({ refs: ["r1", "r2"] }, 2000))
    assert.deepEqual(results.window(1), before)
    assert.ok(results.recall({ refs: ["r2"] }, 2000))
    assert.deepEqual(results.window(1)[1], results.observations()[1])
})

test("tight projection preserves instructions, active targets and entire SQL or a scoped directory", () => {
    const queries = [{ id: "q", datasourceId: id, sql: "SELECT column_0 FROM demo_table_4" }]
    const prompt = { instruction, delivery, queries, validation: [{ code: "destination" }], results: [] }
    const budget = new TurnBudget()
    for (const workspace of [false, true]) {
        const view = projectStep(prompt, new TurnResults(), budget, true, workspace).view
        assert.deepEqual(view, { ...prompt, queries: workspace ? [{ id: "q", datasourceId: id }] : queries })
    }
})

test("an oversized wire body is repacked once before dispatch within the same request allowance", async () => {
    const limits = { ...defaultAssistantLimits, modelRequests: 2, requestKiB: 10 }
    let serialized = 0
    let sent = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(_context, { beforeSend }) {
            serialized++
            beforeSend(serialized === 1 ? 10241 : 5120)
            sent++
            return sent === 1 ? toolCall("describe_dataset", { delivery, tableName: tables[4]!.name, sourceId: id })
                : toolCall("propose_workspace", draft)
        },
    }), { limits })
    const blocks = await assistant.turn(assistantInput({ instruction, datasourceIds: [id] }), turnOptions)
    assert.equal(assertDraft(blocks).title, draft.candidate.title)
    assert.equal(serialized, 3)
    assert.equal(sent, 2)
})

test("review can shrink its wire envelope without losing a proof or charging another request", async () => {
    const limits = { ...defaultAssistantLimits, modelRequests: 3, requestKiB: 64 }
    const requirements = [{ id: "a", requirement: "明细", proof: "component" }, { id: "b", requirement: "字段", proof: "column" }]
    const targets = [{ taskId: "a", kind: "component", componentId: "list" },
        { taskId: "b", kind: "column", componentId: "list", field: "column_0" }]
    let serialized = 0
    let sent = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, { beforeSend, tools }) {
            serialized++
            const view = context as { expected: { taskId: string; possibleRefs: string[] }[]; facts: { ref: string }[] }
            if (serialized === 3) assert.equal(view.facts.length, 3)
            beforeSend(serialized === 3 ? 62 * 1024 + 1 : 1024)
            sent++
            if (sent === 1) return toolCall("describe_dataset", {
                delivery: { goal: "create", requirements, allOrNothing: true }, tableName: tables[4]!.name, sourceId: id,
            })
            if (sent === 2) return toolCall("propose_workspace", { ...draft, targets })
            assert.deepEqual(Object.keys(tools), ["review_delivery"])
            assert.deepEqual(view.facts.map(f => f.ref), view.expected.flatMap(e => e.possibleRefs))
            assert.equal(view.facts.length, 2)
            return toolCall("review_delivery", { decision: "deliver", items: view.expected.map(e => ({
                taskId: e.taskId, status: "completed", refs: e.possibleRefs,
            })) })
        },
    }), { limits })
    const blocks = await assistant.turn(assistantInput({ instruction, datasourceIds: [id] }), turnOptions)
    assert.equal(assertDraft(blocks).title, draft.candidate.title)
    assert.equal(serialized, 4)
    assert.equal(sent, 3)
})
