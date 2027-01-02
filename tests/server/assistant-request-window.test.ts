import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { workspaceGuides } from "../../server/ai/prompt.js"
import { TurnResults, type Observation } from "../../server/ai/turn-results.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { TurnBudget } from "../../server/ai/model-budget.js"
import { projectStep } from "../../server/ai/step-context.js"
import type { TraceEvent } from "../../shared/schemas/assistant-trace.js"
import { assistantInput, assertDraft, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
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
const draft = { create: { title: "核验",
        queries: [{ id: "q", datasourceId: id, sql: "SELECT column_0 FROM demo_table_4" }],
        components: [{ type: "table", id: "list", title: "明细", queryId: "q" }] } }

test("a cold native request can use one delivered schema page and submit a valid first draft without mandatory help", async t => {
    const sent: string[] = []
    const target = tables[4]!
    const request = draft
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        const wire = String(init.body)
        const body = JSON.parse(wire)
        const view = JSON.parse(body.messages[1].content)
        const system = body.messages[0].content
        const names = body.tools.map((tool: { function: { name: string } }) => tool.function.name)
        for (const name of ["propose_workspace", "describe_dataset", "list_workspace_capabilities", "validate_query", "check_workspace"])
            assert.ok(names.includes(name))
        assert.match(system, /ORDER BY.*SELECT.*主键/)
        assert.match(system, /check_workspace.*workspaceCheck/)
        assert.ok(!body.tools.find((t: { function: { name: string } }) => t.function.name === "check_workspace")
            .function.parameters.required.includes("delivery"))
        assert.match(system, /单行聚合.*metric.*输出别名/)
        assert.match(system, /columns.*label.*实际输出名/)
        assert.match(system, /原始列.*inputs/)
        assert.equal(system.includes(workspaceGuides.edit), false)
        assert.equal(system.includes(workspaceGuides.continuity), false)
        sent.push(wire)
        if (sent.length === 1) {
            assert.equal(view.results.length, 0)
            assert.ok(!wire.includes("测试字段属性"))
            return Response.json(chatToolReply({ sourceId: id, tableName: target.name }, "describe_dataset"))
        }
        assert.equal(sent.length, 2)
        assert.equal(view.results[0].data.columns.length, target.columns.length)
        return Response.json(chatToolReply(request, "propose_workspace"))
    })
    const assistant = new WorkspaceAssistant(sources, () => new ConfiguredWorkspaceModel({
        provider: "deepseek", model: "deepseek-flash", baseUrl: "https://mock.invalid", apiKey: "fixture",
    }))
    const blocks = await assistant.turn(assistantInput({ instruction, datasourceIds: [id] }), turnOptions)
    assert.equal(assertDraft(blocks).title, draft.create.title)
    assert.equal(sent.length, 2)
    t.diagnostic(JSON.stringify({ firstBytes: Buffer.byteLength(sent[0]!), totalBytes: sent.reduce((sum, s) => sum + Buffer.byteLength(s), 0) }))
})

test("B17 two pairs of parameter contracts remain together on the next ordinary decision", async t => {
    const names = ["operation.component.update", "operation.component.remove", "component.count", "operation.component.add"]
    let requested = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results } = context as { results: Observation[] }
            assert.equal(results.length, requested)
            for (const [i, item] of results.entries()) {
                assert.partialDeepStrictEqual(item, { tool: "list_workspace_capabilities", data: { contract: names[i] } })
                assert.ok(!Object.hasOwn(item.data as object, "deferred"))
            }
            if (results.length === names.length) {
                const bytes = Buffer.byteLength(JSON.stringify(results))
                t.diagnostic(JSON.stringify({ contractBytes: bytes }))
                assert.ok(bytes <= defaultAssistantLimits.promptKiB * 1024)
                return { kind: "finish", blocks: [{ kind: "text", text: "已查阅参数。", refs: [] }] }
            }
            const calls = names.slice(results.length, results.length + 2).map(contract => toolCall("list_workspace_capabilities", {
                contract,
            }))
            requested += calls.length
            return { kind: "metadata", calls }
        },
    }))
    const [answer] = await assistant.turn(assistantInput({ instruction, datasourceIds: [id] }), turnOptions)
    assert.ok(answer?.kind === "text" && !answer.blocked)
    assert.equal(requested, 4)
})

test("B21–22 a tight window pins already visible hits, newly read pages and recalled references", () => {
    const pages = new TurnResults()
    const raw = "private-search-or-key"
    const tool = "list_workspace_capabilities"
    const first = { ref: "r1", tool, data: { contract: "operation.component.update", capabilities: { edit: {}, [raw]: {} }, search: raw.repeat(40) } }
    pages.add({ observation: first }, true)
    pages.add({ observation: { ref: "r2", tool, data: { contract: raw, input: raw.repeat(40) } } }, true)
    assert.deepEqual(pages.window(1, true), pages.observations())
    pages.consumeWindow()
    assert.equal(pages.restore("r1"), false)
    const fresh = ["describe_workspace", "read_conversation", "read_task_progress", "read_workspace_rules"]
    for (const [i, name] of fresh.entries()) pages.add({
        observation: { ref: "r" + (i + 3), tool: name, data: { items: ["x".repeat(700)] } },
    }, true)
    const current = pages.window(1, true)
    assert.deepEqual(current[0], first)
    assert.deepEqual(current[1]?.data, { deferred: true })
    assert.deepEqual(current.slice(2), pages.observations().slice(2))
    pages.consumeWindow()
    const folded = pages.window(1, true)
    assert.deepEqual(folded[0]?.data, { deferred: true, contract: "operation.component.update", categories: ["edit"] })
    assert.ok(!JSON.stringify(folded).includes(raw))
    assert.ok(pages.recall({ refs: ["r1", "r2"] }))
    assert.deepEqual(pages.window(1, true).slice(0, 2), pages.observations().slice(0, 2))
    pages.consumeWindow()
    pages.window(1, true)
    assert.equal(pages.recall({ refs: ["r1", "r2"] }), false)
})

test("the same nine pages stay together with headroom and remain recallable under cumulative pressure", () => {
    const pages = new TurnResults()
    for (let i = 1; i <= 9; i++) pages.add({ observation: {
        ref: "r" + i, tool: "describe_dataset", data: { sourceId: id, name: "table_" + i, columns: ["x".repeat(8_000)] },
    } })
    const prompt = { instruction, results: pages.observations() }
    const budget = new TurnBudget({ ...defaultAssistantLimits, requestKiB: 1024, modelRequests: 11 })
    const project = () => projectStep(prompt, pages, budget, false, false)
    for (let i = 0; i < 3; i++) budget.reserve(40 * 1024)
    assert.deepEqual(project().view, prompt)
    assert.equal(pages.deferred, 0)
    for (let i = 0; i < 6; i++) budget.reserve(128 * 1024)
    const tight = project().view.results as Observation[]
    assert.deepEqual(tight.at(-1), prompt.results.at(-1))
    assert.partialDeepStrictEqual(tight[0], { data: { deferred: true } })
    assert.ok(pages.deferred < prompt.results.length - 1)
    assert.ok(pages.recall({ refs: ["r1", "r2"] }))
    assert.deepEqual((project().view.results as Observation[]).slice(0, 2), prompt.results.slice(0, 2))
    pages.consumeWindow()
    budget.reserve(40 * 1024)
    assert.deepEqual(project().view, prompt)
})

test("the most recently restored page takes priority over older reads without changing evidence order", () => {
    const pages = new TurnResults()
    for (const ref of ["r1", "r2", "r3"]) pages.add({
        observation: { ref, tool: "describe_dataset", data: { columns: ["x".repeat(1000)] } },
    })
    const original = pages.observations()
    pages.window(1)
    assert.ok(pages.recall({ refs: ["r1"] }))
    pages.window(1)
    pages.consumeWindow()
    const allBytes = Buffer.byteLength(JSON.stringify(original)) - 2
    const view = pages.window(allBytes - pages.restoreBytes("r2"))
    assert.deepEqual(view[0], original[0])
    assert.deepEqual(view[1]?.data, { deferred: true })
    assert.deepEqual(view[2], original[2])
    assert.deepEqual(pages.window(allBytes), original)
})

test("many small sends do not displace an explicitly selected working set at the same remaining byte budget", () => {
    const pages = new TurnResults()
    const refs = Array.from({ length: 9 }, (_, i) => "r" + (i + 1))
    for (const ref of refs) pages.add({
        observation: { ref, tool: "describe_dataset", data: { columns: ["x".repeat(8_000)] } },
    })
    pages.window(1, true)
    pages.consumeWindow()
    assert.ok(pages.recall({ refs: refs.slice(0, 8) }))
    pages.window(1, true)
    pages.consumeWindow()
    const prompt = { instruction, results: pages.observations() }
    for (const count of [6, 36]) {
        const budget = new TurnBudget({ ...defaultAssistantLimits, requestKiB: 1024 })
        for (let i = 0; i < count; i++) budget.reserve(576 * 1024 / count)
        const projection = projectStep(prompt, pages, budget, false, false)
        assert.deepEqual(projection.view, prompt)
        assert.equal(projection.deferred, 0)
    }
})

test("repeated demand keeps an older page beside a fresh one without resetting progress or overrunning the window", () => {
    const pages = new TurnResults()
    const read = (ref: string) => pages.add({ observation: {
        ref, tool: "describe_dataset", data: { columns: ["x".repeat(1200)] },
    } }, true)
    read("r1")
    read("r2")
    pages.consumeWindow()
    for (const first of [true, false]) {
        pages.window(1, true)
        assert.equal(pages.recall({ refs: ["r1"] }), first)
        pages.consumeWindow()
    }
    assert.equal(pages.restore("r2"), false)
    pages.consumeWindow()
    read("r3")
    const original = pages.observations()
    const room = Buffer.byteLength(JSON.stringify(original)) - 2 - pages.restoreBytes("r2")
    const view = pages.window(room)
    assert.deepEqual(view[0], original[0])
    assert.deepEqual(view[1]?.data, { deferred: true })
    assert.deepEqual(view[2], original[2])
    assert.equal(Buffer.byteLength(JSON.stringify(view)), room + 2)
    assert.partialDeepStrictEqual(pages.window(room - 1)[0], { data: { deferred: true } })
})

test("optional pages leave room for corrections without suppressing a requested page or the last send", () => {
    const pages = new TurnResults()
    for (let i = 1; i <= 9; i++) pages.add({ observation: {
        ref: "r" + i, tool: "describe_dataset", data: { columns: ["x".repeat(8_000)] },
    } })
    const prompt = { instruction, results: pages.observations() }
    const limits = { ...defaultAssistantLimits, requestKiB: 192, modelRequests: 4 }
    const budget = new TurnBudget(limits)
    budget.reserve(48 * 1024)
    const project = () => projectStep(prompt, pages, budget, false, false)
    assert.deepEqual(project().view, prompt)
    const limit = new TurnBudget({ ...limits, requestKiB: 128, modelRequests: 3 })
    limit.reserve(48 * 1024, 28 * 1024)
    const withTools = projectStep(prompt, pages, limit, false, false)
    assert.ok(withTools.bytes + 20 * 1024 <= 72 * 1024)
    assert.ok(withTools.deferred > 0)
    assert.ok(pages.recall({ refs: ["r1"] }))
    assert.deepEqual((projectStep(prompt, pages, limit, false, false).view.results as Observation[])[0], prompt.results[0])
    pages.consumeWindow()
    budget.reserve(32 * 1024)
    budget.reserve(32 * 1024)
    assert.equal(budget.remainingRequests, 1)
    assert.deepEqual(project().view, prompt)
    assert.doesNotThrow(() => budget.begin(prompt))
})

test("tightening drops optional dataset hints before business memory and never removes the current instruction", () => {
    const budget = new TurnBudget({ ...defaultAssistantLimits, promptKiB: 4 })
    const goal = { kind: "goal", role: "user", text: "优先定位问题" }
    const prompt = { instruction, workingMemory: [goal], knownDatasets: ["x".repeat(5000)] }
    const project = (minimal: boolean) => projectStep(prompt, undefined, budget, minimal, false)
    assert.deepEqual(project(false).view, { instruction, workingMemory: prompt.workingMemory })
    assert.deepEqual(project(true).view, { instruction, workingMemory: [goal] })
    const decision = { kind: "decision", role: "user", text: "分派", before: "仅查看，不要" }
    const history = { ...prompt, workingMemory: [decision, { kind: "proposal", role: "assistant", text: "增加分派按钮" }] }
    assert.deepEqual(projectStep(history, undefined, budget, true, false).view, { instruction, workingMemory: [decision] })
    goal.text = "x".repeat(5000)
    assert.deepEqual(project(false).view, { instruction })
})

for (const requestKiB of [1024, defaultAssistantLimits.requestKiB]) test(`eight tables, fourteen native decisions, ${requestKiB} KiB`, async t => {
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
            sourceId: id, tableName: tables[index]!.name,
        }, "describe_dataset"))
        if (index < 13) return Response.json(chatToolReply({ refs: ["r" + (index - 7)] }, "recall_results"))
        return Response.json(chatToolReply(draft, "propose_workspace"))
    })
    const assistant = new WorkspaceAssistant(sources, () => new ConfiguredWorkspaceModel({
        provider: "deepseek", model: "deepseek-flash", baseUrl: "https://mock.invalid", apiKey: "fixture",
    }), { limits: { ...defaultAssistantLimits, requestKiB } })
    const blocks = await assistant.turn(assistantInput({ instruction, datasourceIds: [id] }),
        { ...turnOptions, record: event => events.push(event) })
    t.diagnostic(JSON.stringify({ requests: requests.length, compact, expanded }))
    assert.equal(assertDraft(blocks).title, draft.create.title)
    assert.equal(requests.length, 14)
    assert.equal(events.filter(e => e.kind === "decision" && e.tool === "recall_results" && e.detail === "restored").length, 5)
    assert.match(JSON.stringify(pages.get("r1")), /测试字段属性/)
    assert.equal(events.filter(e => e.kind === "tool" && e.tool === "describe_dataset").length, 8)
    assert.equal(events.reduce((n, e) => n + (e.kind === "model" ? e.bytes : 0), 0), compact)
    for (let i = 0; i < 5; i++) {
        const ref = "r" + (i + 1)
        assert.ok(requests[i + 8]!.tools.includes("recall_results"))
        assert.partialDeepStrictEqual(requests[i + 8]!.results[i], { ref, data: { deferred: true } })
        assert.deepEqual(requests[i + 9]!.results[i], pages.get(ref))
        assert.deepEqual(requests.at(-1)!.results[i], pages.get(ref))
    }
    assert.ok(compact <= 750 * 1024)
    assert.ok(compact <= 0.7 * expanded)
})

test("forty long requirements and progress fit without dropping different instructions, reasons or dependencies", t => {
    const requirements = Array.from({length:40}, (_, index) => ({
        id: "项".repeat(62) + String(index).padStart(2,"0"),
        requirement: "核".repeat(198) + String(index).padStart(2,"0"),
    }))
    const progress = taskProgressSchema.parse({items:requirements.map(({id, requirement}, index) => ({
        id, requirement: index === 0 ? "异" + requirement.slice(1) : requirement,
        status: "blocked", reason:"原".repeat(200), suggestion:"建".repeat(200),
        dependsOn:requirements.slice(Math.max(0,index-(index>=35?3:2)),index).map(r=>r.id),
    }))})
    assert.ok(Buffer.byteLength(JSON.stringify(progress)) <= defaultAssistantLimits.toolInputBytes)
    const prompt = { instruction, taskProgress: progress, results: [] }
    const before = structuredClone(prompt)
    const budget = new TurnBudget()
    const window = projectStep(prompt,new TurnResults(),budget,false,true)
    t.diagnostic(JSON.stringify({full:window.sourceBytes, sent:window.bytes}))
    assert.ok(window.sourceBytes >= Buffer.byteLength(JSON.stringify(progress)))
    assert.doesNotThrow(()=>budget.begin(window.view))
    const report=window.view.taskProgress as typeof progress
    assert.deepEqual(report, progress)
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
    const extra = Buffer.byteLength(JSON.stringify(results.observations()[1])) - Buffer.byteLength(JSON.stringify(before[1]))
    assert.throws(() => results.recall({ refs: ["r2"] }, extra - 1))
    assert.deepEqual(results.window(1), before)
    assert.ok(results.recall({ refs: ["r2"] }, extra))
    assert.deepEqual(results.window(1)[1], results.observations()[1])
})

test("tight projection preserves instructions and entire SQL or a scoped directory", () => {
    const queries = [{ id: "q", datasourceId: id, sql: "SELECT column_0 FROM demo_table_4" }]
    const prompt = { instruction, queries, validation: [{ code: "destination" }], results: [] }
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
            return sent === 1 ? toolCall("describe_dataset", { tableName: tables[4]!.name, sourceId: id })
                : toolCall("propose_workspace", draft)
        },
    }), { limits })
    const blocks = await assistant.turn(assistantInput({ instruction, datasourceIds: [id] }), turnOptions)
    assert.equal(assertDraft(blocks).title, draft.create.title)
    assert.equal(serialized, 3)
    assert.equal(sent, 2)
})
